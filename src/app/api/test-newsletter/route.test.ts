import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { pathToFileURL } from 'url';
import * as React from 'react';

Object.assign(process.env, {
  NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  RESEND_API_KEY: 're_test',
  RESEND_FROM_EMAIL: 'test@example.com',
  RESEND_AUDIENCE_ID: 'audience',
  UNSUBSCRIBE_KEY: 'test',
  CRON_KEY: 'cron',
  NEWSLETTER_TEST_SEGMENT_ID: 'test-segment',
});

let sendStatus = 200;
const broadcastRequests: Record<string, unknown>[] = [];

globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === 'https://api.resend.com/broadcasts') {
    broadcastRequests.push(JSON.parse(String(init?.body)));
    if (sendStatus !== 200) {
      return Response.json(
        { name: 'validation_error', message: 'bad from', statusCode: 422 },
        { status: sendStatus }
      );
    }
    return Response.json({ id: 'broadcast-test' });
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
    defaultExport: () => React.createElement('p', null, 'Newsletter'),
  }
);

const { POST } = await import('./route');

function testRequest() {
  return new Request('http://localhost:3000/api/test-newsletter', {
    method: 'POST',
    headers: { Authorization: 'Bearer cron' },
  });
}

describe('POST /api/test-newsletter', () => {
  beforeEach(() => {
    sendStatus = 200;
    broadcastRequests.length = 0;
    process.env.NEWSLETTER_TEST_SEGMENT_ID = 'test-segment';
  });

  it('sends a broadcast to the test segment only', async () => {
    const res = await POST(testRequest());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      message: 'Done',
      broadcastId: 'broadcast-test',
    });
    assert.equal(broadcastRequests.length, 1);
    assert.equal(broadcastRequests[0].segment_id, 'test-segment');
    assert.equal(broadcastRequests[0].send, true);
  });

  it('refuses to send without a test segment', async () => {
    delete process.env.NEWSLETTER_TEST_SEGMENT_ID;
    const res = await POST(testRequest());
    assert.equal(res.status, 500);
    assert.equal(broadcastRequests.length, 0);
  });

  it('returns 500 when Resend rejects the broadcast', async () => {
    sendStatus = 422;
    const res = await POST(testRequest());
    assert.equal(res.status, 500);
  });
});
