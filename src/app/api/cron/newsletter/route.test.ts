import { after, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import * as React from 'react';

// Point the database at a throwaway directory before db.ts is loaded
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-test-'));
Object.assign(process.env, {
  RAILWAY_VOLUME_MOUNT_PATH: dataDir,
  NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  RESEND_API_KEY: 're_test',
  RESEND_FROM_EMAIL: 'test@example.com',
  RESEND_AUDIENCE_ID: 'audience',
  UNSUBSCRIBE_KEY: 'test',
  CRON_KEY: 'cron',
});

const realFetch = globalThis.fetch;
// null means Resend accepts the broadcast
let broadcastError: { status: number; name: string } | null = null;
const broadcastRequests: Record<string, unknown>[] = [];

globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === 'https://api.resend.com/broadcasts') {
    broadcastRequests.push(JSON.parse(String(init?.body)));
    if (broadcastError) {
      return Response.json(
        {
          name: broadcastError.name,
          message: 'details',
          statusCode: broadcastError.status,
        },
        { status: broadcastError.status }
      );
    }
    return Response.json({ id: 'broadcast-1' });
  }
  throw new Error(`unexpected fetch to ${url}`);
};

// Node can't see named exports of .tsx files loaded under tsx, so stand in
// for the email template. Rendering isn't what these tests cover.
mock.module(
  pathToFileURL(
    path.join(process.cwd(), 'src/components/emails/Newsletter.tsx')
  ).href,
  {
    defaultExport: ({ unsubscribeLink }: { unsubscribeLink: string }) =>
      React.createElement('a', { href: unsubscribeLink }, 'Unsubscribe'),
  }
);

const { POST } = await import('./route');
const {
  NEWSLETTER_CRON,
  getDb,
  getLastCronRun,
  getLatestNewsletterSend,
  insertSubmission,
  setSubmissionApproved,
} = await import('@/lib/server/db');

function cronRequest() {
  return new Request('http://localhost:3000/api/cron/newsletter', {
    method: 'POST',
    headers: { Authorization: 'Bearer cron' },
  });
}

function unsentCount() {
  return getDb()
    .prepare<
      [],
      { n: number }
    >('SELECT COUNT(*) AS n FROM submissions WHERE sent_at IS NULL')
    .get()!.n;
}

describe('POST /api/cron/newsletter', () => {
  beforeEach(() => {
    getDb().exec('DELETE FROM submissions');
    getDb().exec('DELETE FROM cron_runs');
    getDb().exec('DELETE FROM newsletter_sends');
    const submission = insertSubmission({
      headline: 'Drummer wanted',
      details: 'Details',
      user_email: 'poster@example.com',
    });
    setSubmissionApproved(submission.id, true);
    broadcastError = null;
    broadcastRequests.length = 0;
  });

  after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('sends one broadcast to the newsletter segment and marks submissions sent', async () => {
    const res = await POST(cronRequest());

    assert.equal(res.status, 200);
    assert.equal(broadcastRequests.length, 1);
    const body = broadcastRequests[0];
    assert.equal(body.segment_id, 'audience');
    assert.equal(body.send, true);
    assert.equal(body.from, 'NYC Musicians Wanted <test@example.com>');
    assert.match(String(body.subject), /^NYC Musicians Wanted: /);
    // Resend fills in each recipient's own unsubscribe link
    assert.match(
      String(body.html),
      /href="\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}"/
    );
    assert.equal(unsentCount(), 0);
    assert.ok(getLastCronRun(NEWSLETTER_CRON));
    assert.equal(getLatestNewsletterSend()?.broadcast_id, 'broadcast-1');
  });

  it('records a run when there is nothing to send', async () => {
    getDb().exec('DELETE FROM submissions');

    const res = await POST(cronRequest());

    assert.equal(res.status, 200);
    assert.equal(broadcastRequests.length, 0);
    assert.ok(getLastCronRun(NEWSLETTER_CRON));
    assert.equal(getLatestNewsletterSend(), undefined);
  });

  it('does not record a run for an unauthorized request', async () => {
    const res = await POST(
      new Request('http://localhost:3000/api/cron/newsletter', {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong' },
      })
    );

    assert.equal(res.status, 401);
    assert.equal(broadcastRequests.length, 0);
    assert.equal(getLastCronRun(NEWSLETTER_CRON), undefined);
  });

  it('leaves submissions unsent and records the failure when Resend rejects the broadcast', async () => {
    broadcastError = { status: 429, name: 'rate_limit_exceeded' };

    const res = await POST(cronRequest());

    assert.equal(res.status, 500);
    // No retry, so a broadcast that went out anyway isn't sent twice
    assert.equal(broadcastRequests.length, 1);
    assert.equal(unsentCount(), 1);
    assert.equal(getLastCronRun(NEWSLETTER_CRON), undefined);
    const latest = getLatestNewsletterSend();
    assert.ok(latest);
    assert.equal(latest.broadcast_id, null);
  });
});
