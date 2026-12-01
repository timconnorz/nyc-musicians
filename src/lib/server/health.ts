import { NextResponse } from 'next/server';
import { Resend } from 'resend';
import { ASSESSMENT_MODEL } from './ai';
import {
  NEWSLETTER_CRON,
  getDb,
  getLastCronRun,
  getLatestNewsletterSend,
} from './db';

// Read-only checks behind GET /health, polled daily by the project monitor.
// Every error string can wake someone up, so only report things that mean
// the app is broken for users, and never include secrets, paths or PII.
// Each string is shown as a bullet in a phone notification, so write it as
// one plain-English sentence a non-engineer can understand at a glance.

// A check can set its own timeout in place of the default
export type Check = [
  name: string,
  run: () => Promise<void>,
  timeoutMs?: number,
];

const CHECK_TIMEOUT_MS = 3000;
const HOUR_MS = 60 * 60 * 1000;

// The newsletter cron runs Mondays and Thursdays at 12:00 UTC (set on
// Railway), so the longest gap between runs is 4 days and an approved post
// should never wait longer than that. Allow an extra day of slack for both.
const NEWSLETTER_MAX_PENDING_HOURS = 5 * 24;
const NEWSLETTER_CRON_MAX_GAP_HOURS = 5 * 24;
// Resend sends a broadcast within minutes; allow plenty of slack before
// treating one that hasn't gone out as stuck
const BROADCAST_GRACE_HOURS = 1;
// Stop checking an old broadcast, e.g. one deleted in the Resend dashboard
const BROADCAST_LOOKBACK_HOURS = 7 * 24;
// Submissions are assessed by the LLM right after they are created
const ASSESSMENT_GRACE_HOURS = 1;
// Ignore unassessed submissions older than this so a single historical
// failure doesn't alert forever
const ASSESSMENT_LOOKBACK_HOURS = 7 * 24;

const REQUIRED_ENV = [
  'NEXT_PUBLIC_APP_URL',
  'SESSION_SECRET',
  'RESEND_API_KEY',
  'RESEND_FROM_EMAIL',
  'RESEND_AUDIENCE_ID',
  'UNSUBSCRIBE_KEY',
  'CRON_KEY',
  'ANTHROPIC_API_KEY',
];

// Names used in the generic messages; the code identifier stays in the logs
const CHECK_LABELS: Record<string, string> = {
  env: 'settings',
  db: 'database',
  newsletter: 'newsletter',
  'newsletter-cron': 'newsletter job',
  'newsletter-delivery': 'newsletter delivery',
  assessment: 'post screening',
  anthropic: 'Anthropic',
  resend: 'email service',
  contacts: 'contact limit',
};

const MAX_MESSAGE_LENGTH = 100;

// Resend's free marketing plan sends broadcasts to up to 1,000 contacts.
// To be safe this counts every contact in the account, including
// unsubscribed ones and the test segment's, not just newsletter subscribers.
const CONTACT_LIMIT = 1000;
// Counting takes one Resend call per 100 contacts, up to 11 calls
const CONTACT_CHECK_TIMEOUT_MS = 10_000;

const RESEND_KEY_ERRORS = new Set<string>([
  'missing_api_key',
  'invalid_api_key',
  'invalid_api_Key',
  'restricted_api_key',
  'validation_error',
]);

/** An error whose message is safe to show in the health response */
class HealthError extends Error {}

function plural(count: number, singular: string, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function formatDuration(ms: number) {
  return ms % 1000 === 0
    ? plural(ms / 1000, 'second')
    : plural(ms, 'millisecond');
}

function missingSettingsMessage(missing: string[]) {
  const names =
    missing.length === 1
      ? missing[0]
      : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  const message =
    missing.length === 1
      ? `The ${names} setting is missing on Railway.`
      : `The ${names} settings are missing on Railway.`;
  if (message.length <= MAX_MESSAGE_LENGTH) return message;
  return `Railway is missing ${missing.length} required settings. Details are in the Railway logs.`;
}

function hoursSince(iso: string) {
  return (Date.now() - new Date(iso).getTime()) / HOUR_MS;
}

function hoursAgoIso(hours: number) {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

export const checks: Check[] = [
  [
    'env',
    async () => {
      const missing = REQUIRED_ENV.filter(name => !process.env[name]);
      // Without the volume, the database is wiped on every deploy
      if (
        process.env.RAILWAY_ENVIRONMENT_NAME &&
        !process.env.RAILWAY_VOLUME_MOUNT_PATH
      ) {
        missing.push('RAILWAY_VOLUME_MOUNT_PATH');
      }
      if (missing.length) {
        console.error('health check "env": missing', missing.join(', '));
        throw new HealthError(missingSettingsMessage(missing));
      }
    },
  ],
  [
    'db',
    async () => {
      getDb().prepare('SELECT 1').get();
    },
  ],
  [
    'newsletter',
    async () => {
      const oldest = getDb()
        .prepare<[], { created_at: string }>(
          `SELECT created_at FROM submissions
           WHERE sent_at IS NULL AND approved = 1
           ORDER BY created_at ASC LIMIT 1`
        )
        .get();
      if (!oldest) return;
      const hours = hoursSince(oldest.created_at);
      if (hours > NEWSLETTER_MAX_PENDING_HOURS) {
        // The cron check below covers runs stopping, so this one fires
        // when runs happen but sending fails
        throw new HealthError(
          `An approved post has been waiting ${plural(Math.floor(hours / 24), 'day')} to go out in the newsletter.`
        );
      }
    },
  ],
  [
    'newsletter-cron',
    async () => {
      const last = getLastCronRun(NEWSLETTER_CRON);
      if (!last) {
        throw new HealthError(
          'The newsletter job has no record of ever running successfully.'
        );
      }
      const hours = hoursSince(last);
      if (hours > NEWSLETTER_CRON_MAX_GAP_HOURS) {
        throw new HealthError(
          `The newsletter job hasn't run successfully in ${plural(Math.floor(hours / 24), 'day')}.`
        );
      }
    },
  ],
  [
    'newsletter-delivery',
    async () => {
      const latest = getLatestNewsletterSend();
      if (!latest) return;
      // Stays failing until a later run gets a broadcast out, since the
      // posts it carried are still waiting
      if (!latest.broadcast_id) {
        throw new HealthError(
          'The email service rejected the latest newsletter, so subscribers never got it.'
        );
      }
      const hours = hoursSince(latest.attempted_at);
      if (hours < BROADCAST_GRACE_HOURS || hours > BROADCAST_LOOKBACK_HOURS) {
        return;
      }
      const key = process.env.RESEND_API_KEY;
      // The resend check reports a missing key
      if (!key) return;
      const { data, error } = await new Resend(key).broadcasts.get(
        latest.broadcast_id
      );
      if (error) throw new Error(`Resend error ${error.name}`);
      if (data.status !== 'sent') {
        throw new HealthError(
          `The latest newsletter still hasn't gone out ${plural(Math.floor(hours), 'hour')} after it was handed to the email service.`
        );
      }
    },
  ],
  [
    'assessment',
    async () => {
      const { count } = getDb()
        .prepare<[string, string], { count: number }>(
          `SELECT COUNT(*) AS count FROM submissions
           WHERE approved IS NULL AND created_at < ? AND created_at > ?`
        )
        .get(
          hoursAgoIso(ASSESSMENT_GRACE_HOURS),
          hoursAgoIso(ASSESSMENT_LOOKBACK_HOURS)
        )!;
      if (count > 0) {
        const waiting =
          count === 1
            ? 'There is 1 submission that has'
            : `There are ${count} submissions that have`;
        throw new HealthError(
          `${waiting} waited over ${plural(ASSESSMENT_GRACE_HOURS, 'hour')} to be screened.`
        );
      }
    },
  ],
  [
    'anthropic',
    async () => {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) {
        throw new HealthError(
          "There's no Anthropic API key, so new posts can't be screened."
        );
      }
      // Free metadata lookup: confirms the key works and the model still exists
      const res = await fetch(
        `https://api.anthropic.com/v1/models/${ASSESSMENT_MODEL}`,
        {
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          cache: 'no-store',
        }
      );
      if (res.status === 404) {
        throw new HealthError(
          `Anthropic can't find the ${ASSESSMENT_MODEL} model, so new posts can't be screened.`
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new HealthError(
          "Anthropic rejected the API key, so new posts can't be screened."
        );
      }
      if (!res.ok) throw new Error(`Anthropic responded ${res.status}`);
    },
  ],
  [
    'resend',
    async () => {
      const key = process.env.RESEND_API_KEY;
      const segmentId = process.env.RESEND_AUDIENCE_ID;
      if (!key || !segmentId) {
        throw new HealthError(
          "The email service isn't set up, so the newsletter can't be sent."
        );
      }
      // Read-only: confirms the key works and the newsletter segment exists
      const { error } = await new Resend(key).segments.get(segmentId);
      if (!error) return;
      if (error.name === 'not_found') {
        throw new HealthError(
          "The email service can't find the newsletter's subscriber list."
        );
      }
      // The SDK's types lag the API, which also returns invalid_api_key,
      // restricted_api_key, and validation_error for a malformed key
      if (RESEND_KEY_ERRORS.has(error.name)) {
        throw new HealthError(
          "The email service rejected the API key, so emails can't be sent."
        );
      }
      throw new Error(`Resend error ${error.name}`);
    },
  ],
  [
    'contacts',
    async () => {
      const key = process.env.RESEND_API_KEY;
      // The resend check reports a missing key
      if (!key) return;
      const resend = new Resend(key);
      // Count only far enough to know whether the limit is passed
      let count = 0;
      let after: string | undefined;
      for (;;) {
        const { data, error } = await resend.contacts.list({
          limit: 100,
          ...(after ? { after } : {}),
        });
        if (error) throw new Error(`Resend error ${error.name}`);
        count += data.data.length;
        if (count > CONTACT_LIMIT) {
          throw new HealthError(
            `The email service has over ${CONTACT_LIMIT.toLocaleString('en-US')} contacts, the free plan's limit, so newsletters may not reach everyone.`
          );
        }
        if (!data.has_more || !data.data.length) return;
        after = data.data[data.data.length - 1].id;
      }
    },
    CONTACT_CHECK_TIMEOUT_MS,
  ],
];

function withTimeout<T>(promise: Promise<T>, ms: number, label: string) {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new HealthError(
            `The ${label} check timed out after ${formatDuration(ms)}.`
          )
        ),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function labelFor(name: string) {
  return CHECK_LABELS[name] ?? name;
}

export async function runChecks(
  toRun: Check[] = checks,
  timeoutMs = CHECK_TIMEOUT_MS
) {
  const results = await Promise.allSettled(
    toRun.map(([name, run, checkTimeoutMs]) =>
      withTimeout(
        Promise.resolve().then(run),
        checkTimeoutMs ?? timeoutMs,
        labelFor(name)
      )
    )
  );
  return results.flatMap((result, i) => {
    if (result.status === 'fulfilled') return [];
    const name = toRun[i][0];
    // Only a HealthError's message reaches the response, and it is always
    // written by us. Driver and SDK errors can carry hostnames or
    // credentials, so they are logged to Railway and reported generically.
    if (result.reason instanceof HealthError) {
      return [result.reason.message];
    }
    console.error(`health check "${name}" failed`, result.reason);
    return [
      `The ${labelFor(name)} check failed unexpectedly. Details are in the Railway logs.`,
    ];
  });
}

export async function healthResponse(toRun: Check[] = checks) {
  let errors: string[];
  try {
    errors = await runChecks(toRun);
  } catch (error) {
    console.error('health check runner failed', error);
    errors = [
      'The health check itself failed unexpectedly. Details are in the Railway logs.',
    ];
  }
  return NextResponse.json(
    { errors },
    {
      status: errors.length ? 503 : 200,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}
