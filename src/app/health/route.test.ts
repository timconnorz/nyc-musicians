import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Point the database at a throwaway directory before db.ts is loaded
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-test-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = dataDir;
const env = {
  NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  SESSION_SECRET: 'test',
  RESEND_API_KEY: 're_test',
  RESEND_FROM_EMAIL: 'test@example.com',
  RESEND_AUDIENCE_ID: 'audience',
  UNSUBSCRIBE_KEY: 'test',
  CRON_KEY: 'test',
  ANTHROPIC_API_KEY: 'sk-ant-test',
};

const realFetch = globalThis.fetch;
let anthropicStatus = 200;
// null means a healthy segment lookup
let resendError: { status: number; name: string } | null = null;
let broadcastStatus = 'sent';
let contactCount = 0;
const contactPageRequests: string[] = [];
const broadcastLookups: string[] = [];

const { GET } = await import('./route');
const { healthResponse, runChecks } = await import('@/lib/server/health');
const { NEWSLETTER_CRON, getDb, recordCronRun, recordNewsletterSend } =
  await import('@/lib/server/db');

function setLastCronRun(iso: string) {
  getDb()
    .prepare('UPDATE cron_runs SET completed_at = ? WHERE name = ?')
    .run(iso, NEWSLETTER_CRON);
}

function daysAgoIso(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function setLastSendTime(iso: string) {
  getDb().prepare('UPDATE newsletter_sends SET attempted_at = ?').run(iso);
}

function hoursAgoIso(hours: number) {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

describe('GET /health', () => {
  before(() => {
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.startsWith('https://api.anthropic.com/')) {
        return new Response('{}', { status: anthropicStatus });
      }
      if (url.startsWith('https://api.resend.com/contacts')) {
        contactPageRequests.push(url);
        // Paginate like the real API, with contact IDs c0, c1, ...
        const params = new URL(url).searchParams;
        const limit = Number(params.get('limit') ?? 20);
        const after = params.get('after');
        const start = after ? Number(after.slice(1)) + 1 : 0;
        const end = Math.min(start + limit, contactCount);
        const data = [];
        for (let i = start; i < end; i++) {
          data.push({ id: `c${i}`, email: `m${i}@example.com` });
        }
        return Response.json({
          object: 'list',
          data,
          has_more: end < contactCount,
        });
      }
      if (url.startsWith('https://api.resend.com/broadcasts/')) {
        const id = url.split('/').pop()!;
        broadcastLookups.push(id);
        return Response.json({
          object: 'broadcast',
          id,
          status: broadcastStatus,
        });
      }
      if (url.startsWith('https://api.resend.com/')) {
        if (resendError) {
          return Response.json(
            {
              name: resendError.name,
              message: 'details',
              statusCode: resendError.status,
            },
            { status: resendError.status }
          );
        }
        return Response.json({ id: 'audience', name: 'Newsletter' });
      }
      throw new Error(`unexpected fetch to ${url}`);
    };
  });

  after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    Object.assign(process.env, env);
    anthropicStatus = 200;
    resendError = null;
    getDb().exec('DELETE FROM submissions');
    getDb().exec('DELETE FROM newsletter_sends');
    broadcastStatus = 'sent';
    broadcastLookups.length = 0;
    contactCount = 169;
    contactPageRequests.length = 0;
    recordCronRun(NEWSLETTER_CRON);
  });

  it('returns 200 with no errors when healthy', async () => {
    const res = await GET();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.match(res.headers.get('Content-Type') ?? '', /application\/json/);
    assert.deepEqual(await res.json(), { errors: [] });
  });

  it('returns 503 when an approved post has gone unsent', async () => {
    getDb()
      .prepare(
        `INSERT INTO submissions (created_at, headline, details, user_email, approved)
         VALUES (?, 'Drummer wanted', 'Details', 'a@example.com', 1)`
      )
      .run(daysAgoIso(10));

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'An approved post has been waiting 10 days to go out in the newsletter.',
      ],
    });
  });

  it('reports a newsletter cron that stopped running, with nothing to send', async () => {
    setLastCronRun(daysAgoIso(6));

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: ["The newsletter job hasn't run successfully in 6 days."],
    });
  });

  it('allows the normal 4-day gap between newsletter runs', async () => {
    setLastCronRun(daysAgoIso(4.5));

    const res = await GET();
    assert.equal(res.status, 200);
  });

  it('reports a newsletter cron with no recorded run', async () => {
    getDb().exec('DELETE FROM cron_runs');

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The newsletter job has no record of ever running successfully.',
      ],
    });
  });

  it('reports a newsletter broadcast the email service rejected', async () => {
    recordNewsletterSend({ broadcastId: null });

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The email service rejected the latest newsletter, so subscribers never got it.',
      ],
    });
  });

  it('clears a rejected newsletter once a later broadcast goes out', async () => {
    recordNewsletterSend({ broadcastId: null });
    recordNewsletterSend({ broadcastId: 'broadcast-2' });
    setLastSendTime(hoursAgoIso(2));

    const res = await GET();
    assert.equal(res.status, 200);
    assert.deepEqual(broadcastLookups, ['broadcast-2']);
  });

  it('reports a broadcast that still has not gone out after an hour', async () => {
    recordNewsletterSend({ broadcastId: 'broadcast-1' });
    setLastSendTime(hoursAgoIso(3));
    broadcastStatus = 'queued';

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        "The latest newsletter still hasn't gone out 3 hours after it was handed to the email service.",
      ],
    });
  });

  it('gives a just-sent broadcast time to go out', async () => {
    recordNewsletterSend({ broadcastId: 'broadcast-1' });
    broadcastStatus = 'queued';

    const res = await GET();
    assert.equal(res.status, 200);
    assert.equal(broadcastLookups.length, 0);
  });

  it('stops checking a broadcast after a week', async () => {
    recordNewsletterSend({ broadcastId: 'broadcast-1' });
    setLastSendTime(hoursAgoIso(8 * 24));
    broadcastStatus = 'queued';

    const res = await GET();
    assert.equal(res.status, 200);
    assert.equal(broadcastLookups.length, 0);
  });

  it('allows exactly 1,000 contacts', async () => {
    contactCount = 1000;

    const res = await GET();
    assert.equal(res.status, 200);
  });

  it('reports more contacts than the free plan allows', async () => {
    contactCount = 5000;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        "The email service has over 1,000 contacts, the free plan's limit, so newsletters may not reach everyone.",
      ],
    });
    // Stops counting once past the limit
    assert.equal(contactPageRequests.length, 11);
  });

  it('reports submissions the LLM never assessed', async () => {
    getDb()
      .prepare(
        `INSERT INTO submissions (created_at, headline, details, user_email)
         VALUES (?, 'Bassist wanted', 'Details', 'a@example.com')`
      )
      .run(daysAgoIso(1));

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'There is 1 submission that has waited over 1 hour to be screened.',
      ],
    });
  });

  it('uses the plural for several unassessed submissions', async () => {
    const insert = getDb().prepare(
      `INSERT INTO submissions (created_at, headline, details, user_email)
       VALUES (?, 'Bassist wanted', 'Details', 'a@example.com')`
    );
    for (let i = 0; i < 3; i++) insert.run(daysAgoIso(1));

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'There are 3 submissions that have waited over 1 hour to be screened.',
      ],
    });
  });

  it('reports a retired model and missing env vars by name only', async () => {
    anthropicStatus = 404;
    delete process.env.CRON_KEY;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The CRON_KEY setting is missing on Railway.',
        "Anthropic can't find the claude-haiku-5-5 model, so new posts can't be screened.",
      ],
    });
  });

  it('lists several missing env vars in one sentence', async () => {
    delete process.env.CRON_KEY;
    delete process.env.SESSION_SECRET;
    delete process.env.UNSUBSCRIBE_KEY;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The SESSION_SECRET, UNSUBSCRIBE_KEY and CRON_KEY settings are missing on Railway.',
      ],
    });
  });

  it('counts missing env vars when naming them all would be too long', async () => {
    for (const name of [
      'NEXT_PUBLIC_APP_URL',
      'SESSION_SECRET',
      'RESEND_FROM_EMAIL',
      'UNSUBSCRIBE_KEY',
      'CRON_KEY',
    ]) {
      delete process.env[name];
    }

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'Railway is missing 5 required settings. Details are in the Railway logs.',
      ],
    });
  });

  it('reports a missing Anthropic API key', async () => {
    delete process.env.ANTHROPIC_API_KEY;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The ANTHROPIC_API_KEY setting is missing on Railway.',
        "There's no Anthropic API key, so new posts can't be screened.",
      ],
    });
  });

  it('reports a rejected Anthropic API key', async () => {
    anthropicStatus = 401;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        "Anthropic rejected the API key, so new posts can't be screened.",
      ],
    });
  });

  it('reports an unexpected Anthropic response generically', async () => {
    anthropicStatus = 500;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The Anthropic check failed unexpectedly. Details are in the Railway logs.',
      ],
    });
  });

  it('reports an email service that is not set up', async () => {
    delete process.env.RESEND_AUDIENCE_ID;

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The RESEND_AUDIENCE_ID setting is missing on Railway.',
        "The email service isn't set up, so the newsletter can't be sent.",
      ],
    });
  });

  it('reports a missing newsletter segment', async () => {
    resendError = { status: 404, name: 'not_found' };

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        "The email service can't find the newsletter's subscriber list.",
      ],
    });
  });

  it('reports a rejected email service API key', async () => {
    resendError = { status: 403, name: 'invalid_api_key' };

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        "The email service rejected the API key, so emails can't be sent.",
      ],
    });
  });

  it('reports an unexpected email service error generically', async () => {
    resendError = { status: 500, name: 'internal_server_error' };

    const res = await GET();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The email service check failed unexpectedly. Details are in the Railway logs.',
      ],
    });
  });
});

describe('runChecks', () => {
  it('times out a hanging check without waiting for it', async () => {
    const started = Date.now();
    const errors = await runChecks(
      [
        ['ok', async () => {}],
        ['hang', () => new Promise(() => {})],
      ],
      50
    );
    assert.deepEqual(errors, [
      'The hang check timed out after 50 milliseconds.',
    ]);
    assert.ok(Date.now() - started < 1000);
  });

  it("uses a check's own timeout over the default", async () => {
    const errors = await runChecks(
      [['contacts', () => new Promise(() => {}), 50]],
      60_000
    );
    assert.deepEqual(errors, [
      'The contact limit check timed out after 50 milliseconds.',
    ]);
  });

  it('names the check in plain English when it times out', async () => {
    const errors = await runChecks([['db', () => new Promise(() => {})]], 1000);
    assert.deepEqual(errors, ['The database check timed out after 1 second.']);
  });

  it('describes the default 3-second timeout in seconds', async () => {
    const errors = await runChecks(
      [['newsletter-cron', () => new Promise(() => {})]],
      3000
    );
    assert.deepEqual(errors, [
      'The newsletter job check timed out after 3 seconds.',
    ]);
  });

  it('never leaks secrets from a failing dependency', async () => {
    const res = await healthResponse([
      [
        'db',
        async () => {
          throw new Error(
            'connect failed: postgres://admin:hunter2@db.internal:5432/prod'
          );
        },
      ],
    ]);
    const text = await res.text();
    for (const secret of ['hunter2', 'admin', 'db.internal', '5432']) {
      assert.ok(!text.includes(secret), `response leaked ${secret}`);
    }
    assert.equal(res.status, 503);
    assert.deepEqual(JSON.parse(text), {
      errors: [
        'The database check failed unexpectedly. Details are in the Railway logs.',
      ],
    });
  });

  it('reports a failure of the check runner itself', async () => {
    const res = await healthResponse(null as unknown as []);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      errors: [
        'The health check itself failed unexpectedly. Details are in the Railway logs.',
      ],
    });
  });
});
