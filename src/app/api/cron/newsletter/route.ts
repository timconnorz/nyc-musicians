import { NextResponse } from 'next/server';
import {
  NEWSLETTER_CRON,
  getUnsentApprovedSubmissions,
  markSubmissionsSent,
  recordCronRun,
  recordNewsletterSend,
} from '@/lib/server/db';
import { sendNewsletterBroadcast } from '@/lib/server/newsletter';
import { getSegmentId } from '@/lib/server/resend';
import { assessPendingSubmissions } from '@/lib/server/ai';

export async function POST(request: Request) {
  const response = await runNewsletter(request);
  // Heartbeat for /health. Only a run that finished without error counts,
  // whether or not it had anything to send.
  if (response.status === 200) {
    try {
      recordCronRun(NEWSLETTER_CRON);
    } catch (error) {
      console.error('Failed to record newsletter cron run:', error);
    }
  }
  return response;
}

async function runNewsletter(request: Request) {
  try {
    console.log('STARTING NEWSLETTER CRON JOB');

    // verify CRON_KEY in authorization header
    console.log('Checking authorization...');
    const authorization = request.headers.get('Authorization');
    if (!authorization || authorization !== `Bearer ${process.env.CRON_KEY}`) {
      console.log('Authorization failed:', {
        hasAuth: !!authorization,
        hasCronKey: !!process.env.CRON_KEY,
      });
      return NextResponse.json(
        {
          message: 'Unauthorized',
        },
        { status: 401 }
      );
    }
    console.log('Authorization successful');

    console.log('Checking environment variables...');
    if (!process.env.RESEND_AUDIENCE_ID) {
      console.log('RESEND_AUDIENCE_ID not set');
      return NextResponse.json(
        {
          message: 'Audience ID not set',
        },
        { status: 500 }
      );
    }
    console.log('Environment variables OK');

    // Retry any submissions whose assessment failed when they were created
    console.log('Assessing pending submissions...');
    const pending = await assessPendingSubmissions();
    console.log('Pending submissions assessed:', pending);

    // Then get all submissions which have not yet been sent
    // And which have been approved by the LLM
    console.log('Querying submissions...');
    const submissions = getUnsentApprovedSubmissions();

    if (!submissions.length) {
      console.log('No submissions to send');
      return NextResponse.json({
        message: 'No submissions to send',
      });
    }

    console.log(`Found ${submissions?.length} submissions to send`);

    console.log('Sending newsletter broadcast...');
    let broadcastId: string;
    try {
      broadcastId = await sendNewsletterBroadcast({
        segmentId: getSegmentId(),
        submissions,
        name: `Newsletter ${new Date().toISOString().slice(0, 10)}`,
      });
    } catch (error) {
      // Leave the submissions unsent so the next run retries them
      recordNewsletterSend({ broadcastId: null });
      throw error;
    }
    markSubmissionsSent(submissions.map(submission => submission.id));
    // Only for /health, so a failure here mustn't fail a run that sent
    try {
      recordNewsletterSend({ broadcastId });
    } catch (error) {
      console.error('Failed to record newsletter send:', error);
    }

    console.log(
      `Sent ${submissions.length} submissions in broadcast ${broadcastId}`
    );
    return NextResponse.json({
      message: `Cron Completed! Sent ${submissions.length} submissions`,
    });
  } catch (error) {
    console.error('Error in weekly cron job:', error);
    console.error('Error details:', {
      message: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : 'No stack trace',
      name: error instanceof Error ? error.name : 'Unknown error type',
    });
    return NextResponse.json(
      {
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
