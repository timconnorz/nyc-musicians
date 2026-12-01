import { Resend } from 'resend';
if (!process.env.RESEND_API_KEY) {
  throw new Error('RESEND_API_KEY is not set');
}

let resend: Resend;

export const getResend = () => {
  if (!resend) {
    resend = new Resend(process.env.RESEND_API_KEY);
  }
  return resend;
};

export const fromString = `NYC Musicians Wanted <${process.env.RESEND_FROM_EMAIL}>`;

// Resend renamed Audiences to Segments and kept the IDs, so the env var
// still holds the newsletter's audience ID, which is now its segment ID
export function getSegmentId() {
  if (!process.env.RESEND_AUDIENCE_ID) {
    throw new Error('RESEND_AUDIENCE_ID is not set');
  }
  return process.env.RESEND_AUDIENCE_ID;
}

// Payload of the signed unsubscribe links in newsletters sent before the
// switch to broadcasts. Those links stay valid for 30 days.
export interface UnsubscribeRequestJWTPayload {
  contactId: string;
}
