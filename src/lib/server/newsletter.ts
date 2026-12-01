import NewsletterExport from '@/components/emails/Newsletter';
import { fromString, getResend } from './resend';

// Under plain Node (tsx scripts) the .tsx template loads as CommonJS, so the
// default import is its whole exports object rather than the component, and
// a named import fails outright. Next and the test mocks give the component.
const Newsletter =
  typeof NewsletterExport === 'function'
    ? NewsletterExport
    : (NewsletterExport as unknown as { default: typeof NewsletterExport })
        .default;

// Resend swaps this for each recipient's own unsubscribe link, and marks the
// contact unsubscribed when they use it
export const RESEND_UNSUBSCRIBE_URL = '{{{RESEND_UNSUBSCRIBE_URL}}}';

interface NewsletterSubmission {
  headline: string;
  details: string;
  user_email: string;
}

/**
 * Send the newsletter to every subscribed contact in a segment as a single
 * Resend broadcast, which counts against the marketing allowance rather than
 * the transactional daily quota. Returns the broadcast ID.
 */
export async function sendNewsletterBroadcast({
  segmentId,
  submissions,
  name,
}: {
  segmentId: string;
  submissions: NewsletterSubmission[];
  name: string;
}) {
  // Today's date in the format "Jan 12, 2023"
  const date = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  // The SDK returns API errors rather than throwing them. No retries: if a
  // create call fails but the broadcast went out anyway, a retry would send
  // the newsletter twice. The next cron run retries unsent posts instead.
  const { data, error } = await getResend().broadcasts.create({
    name,
    segmentId,
    from: fromString,
    subject: `NYC Musicians Wanted: ${date}`,
    react: Newsletter({
      date,
      submissions,
      unsubscribeLink: RESEND_UNSUBSCRIBE_URL,
    }),
    send: true,
  });
  if (error) {
    throw new Error(`Resend broadcast failed: ${error.name}: ${error.message}`);
  }
  return data.id;
}
