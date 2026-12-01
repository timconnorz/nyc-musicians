import dotenv from 'dotenv';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Locally, variables come from .env.local. On Railway there is no such file
// and they are set on the service. Check for the file itself rather than
// NODE_ENV, which nothing sets when this runs under plain tsx.
const envPath = resolve(__dirname, '.env.local');

if (fs.existsSync(envPath)) {
  console.log('Loading .env file from:', envPath);
  const result = dotenv.config({ path: envPath });
  if (result.error) {
    console.error('Error loading .env file:', result.error.message);
    process.exit(1);
  } else {
    console.log('.env file loaded successfully');
  }
} else {
  console.log('No .env.local found, using environment variables');
}

const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
if (!baseUrl) {
  console.error('Error: NEXT_PUBLIC_APP_URL is not defined in the environment');
  process.exit(1);
}
console.log('Base URL:', baseUrl);

const url = new URL(`${baseUrl}/api/cron/newsletter`);

const cronKey = process.env.CRON_KEY;
if (!cronKey) {
  console.error('Error: CRON_KEY is not defined in the environment');
  process.exit(1);
}

// Exit non-zero on any failure so Railway marks the run as failed. The
// newsletter route returns 200 only when the run completed.
async function main() {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cronKey}` },
      // Sending retries failed batches, so allow plenty of time
      signal: AbortSignal.timeout(5 * 60 * 1000),
    });
  } catch (error) {
    console.error('Error during request:', error);
    process.exit(1);
  }

  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON; log the raw text below
  }

  if (!res.ok) {
    console.error(`Newsletter cron failed with status ${res.status}:`, body);
    process.exit(1);
  }
  console.log(body);
}

main();
