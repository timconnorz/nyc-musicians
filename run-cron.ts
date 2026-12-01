import https from 'https';
import http from 'http';
import dotenv from 'dotenv';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { NextResponse } from 'next/server';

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

// Use http for localhost, https for other URLs
const protocol = url.hostname === 'localhost' ? http : https;

protocol
  .request(
    url.toString(),
    { method: 'POST', headers: { Authorization: `Bearer ${cronKey}` } },
    res => {
      let data = '';
      res.on('data', chunk => (data += chunk));
      res.on('end', () => {
        try {
          console.log(JSON.parse(data));
        } catch (error) {
          console.error('Error parsing response:', data);
        }
      });
    }
  )
  .on('error', err => console.error('Error during request:', err))
  .end();
