// Live end-to-end check of the newsletter broadcast, sent only to a separate
// "Newsletter test" segment, never the real subscribers.
//
//   RESEND_API_KEY=... RESEND_FROM_EMAIL=... \
//     pnpm tsx scripts/test-newsletter-broadcast.ts you@example.com
//
// It creates the test segment if needed, adds your address and Resend's
// delivered@resend.dev test inbox to it, sends the newsletter through the
// same code as the cron job, then waits for Resend to report delivery.
//
// To look again at a broadcast already sent, without sending another:
//
//   RESEND_API_KEY=... RESEND_FROM_EMAIL=... \
//     pnpm tsx scripts/test-newsletter-broadcast.ts --check <broadcast id>
import { Resend } from 'resend';
import type { BroadcastRecipientEventType } from 'resend';
import { sendNewsletterBroadcast } from '@/lib/server/newsletter';

const TEST_SEGMENT_NAME = 'Newsletter test';
const RESEND_TEST_INBOX = 'delivered@resend.dev';

const checkOnly = process.argv[2] === '--check';
const testEmail = process.argv[checkOnly ? 3 : 2];
if (
  !testEmail ||
  !process.env.RESEND_API_KEY ||
  !process.env.RESEND_FROM_EMAIL
) {
  console.error(
    'Usage: RESEND_API_KEY=... RESEND_FROM_EMAIL=... pnpm tsx scripts/test-newsletter-broadcast.ts you@example.com'
  );
  process.exit(1);
}

const resend = new Resend(process.env.RESEND_API_KEY);

function check<T>(
  label: string,
  {
    data,
    error,
  }: { data: T | null; error: { name: string; message: string } | null }
): T {
  if (error || !data) {
    throw new Error(`${label} failed: ${error?.name}: ${error?.message}`);
  }
  return data;
}

async function findOrCreateTestSegment() {
  const segments = check('List segments', await resend.segments.list());
  const existing = segments.data.find(s => s.name === TEST_SEGMENT_NAME);
  if (existing) return existing.id;
  return check(
    'Create segment',
    await resend.segments.create({ name: TEST_SEGMENT_NAME })
  ).id;
}

async function addToSegment(email: string, segmentId: string) {
  // Creating fails for an address that's already a contact, e.g. a real
  // subscriber, so fall back to adding the existing contact to the segment
  const created = await resend.contacts.create({
    email,
    unsubscribed: false,
    segments: [{ id: segmentId }],
  });
  if (!created.error) return;
  check(
    'Add contact to segment',
    await resend.contacts.segments.add({ email, segmentId })
  );
}

const EVENT_TYPES: BroadcastRecipientEventType[] = [
  'sent',
  'delivered',
  'bounced',
  'suppressed',
  'complained',
  'unsubscribed',
];

/** Every recipient event Resend has recorded for the broadcast, by type */
async function recipientsByType(broadcastId: string) {
  const result: Partial<Record<BroadcastRecipientEventType, string[]>> = {};
  for (const type of EVENT_TYPES) {
    const { data } = check(
      `List ${type} recipients`,
      await resend.broadcasts.recipients(broadcastId, { type })
    );
    if (data.length) result[type] = data.map(r => r.email);
  }
  return result;
}

async function checkBroadcast(broadcastId: string) {
  const broadcast = check(
    'Get broadcast',
    await resend.broadcasts.get(broadcastId)
  );
  console.log(`Broadcast status: ${broadcast.status}`);
  console.log('Recipients by event:', await recipientsByType(broadcastId));
}

async function main() {
  if (checkOnly) return checkBroadcast(testEmail);

  const segmentId = await findOrCreateTestSegment();
  console.log(`Test segment: ${segmentId}`);
  for (const email of [testEmail, RESEND_TEST_INBOX]) {
    await addToSegment(email, segmentId);
  }
  const contacts = check(
    'List test contacts',
    await resend.contacts.list({ segmentId })
  );
  console.log(
    'Test segment contacts:',
    contacts.data.map(
      c => `${c.email}${c.unsubscribed ? ' (unsubscribed)' : ''}`
    )
  );

  const broadcastId = await sendNewsletterBroadcast({
    segmentId,
    name: `Newsletter test ${new Date().toISOString()}`,
    submissions: [
      {
        headline: 'Test post: drummer wanted',
        details: 'This is a test of the newsletter broadcast. Please ignore.',
        user_email: 'test@example.com',
      },
    ],
  });
  console.log(`Broadcast created: ${broadcastId}`);

  // Same status the /health check reads
  for (let i = 0; i < 24; i++) {
    const broadcast = check(
      'Get broadcast',
      await resend.broadcasts.get(broadcastId)
    );
    console.log(`Broadcast status: ${broadcast.status}`);
    if (broadcast.status === 'sent') break;
    await new Promise(resolve => setTimeout(resolve, 5000));
  }

  // Delivery events can lag the sent status, sometimes by minutes
  const expected = contacts.data.filter(c => !c.unsubscribed).length;
  for (let i = 0; i < 18; i++) {
    const events = await recipientsByType(broadcastId);
    console.log('Recipients by event:', events);
    if ((events.delivered?.length ?? 0) >= expected) {
      console.log(
        `\nOK. Set NEWSLETTER_TEST_SEGMENT_ID=${segmentId} on Railway to use /api/test-newsletter.`
      );
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10000));
  }
  console.log(
    `\nNot every test contact was reported delivered within 3 minutes. Check again later with --check ${broadcastId}`
  );
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
