import { NextResponse } from 'next/server';
import { sendNewsletterBroadcast } from '@/lib/server/newsletter';

// Sends a sample newsletter through the same broadcast path as the cron job,
// to a separate Resend segment that holds only test addresses
export async function POST(request: Request) {
  try {
    // verify CRON_KEY in authorization header
    const authorization = request.headers.get('Authorization');
    if (!authorization || authorization !== `Bearer ${process.env.CRON_KEY}`) {
      return NextResponse.json(
        {
          message: 'Unauthorized',
        },
        { status: 401 }
      );
    }

    const segmentId = process.env.NEWSLETTER_TEST_SEGMENT_ID;
    if (!segmentId) {
      return NextResponse.json(
        { message: 'NEWSLETTER_TEST_SEGMENT_ID is not set' },
        { status: 500 }
      );
    }

    const broadcastId = await sendNewsletterBroadcast({
      segmentId,
      name: `Newsletter test ${new Date().toISOString()}`,
      submissions: [
        {
          headline: 'Test Submission',
          details: 'Test Details',
          user_email: 'test@example.com',
        },
      ],
    });

    return NextResponse.json({
      message: 'Done',
      broadcastId,
    });
  } catch (error) {
    console.error('Error:', error);
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 }
    );
  }
}
