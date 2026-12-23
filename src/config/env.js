const dotenv = require('dotenv');

dotenv.config();

function parseBoolean(value, defaultValue) {
  if (value === undefined || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean value for VALIDATE_TWILIO_SIGNATURE: "${value}". Expected "true" or "false".`);
}

function parsePort(value, defaultPort) {
  if (value === undefined || value === '') {
    return defaultPort;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: "${value}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

function validateWssUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).trim()) {
    throw new Error('Missing required environment variable: PUBLIC_WSS_URL');
  }

  const trimmed = String(rawUrl).trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid PUBLIC_WSS_URL: must be a valid WebSocket URL (e.g., wss://your-domain.ngrok-free.app/media).');
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Invalid PUBLIC_WSS_URL protocol "${parsed.protocol}". Expected "wss:" (required by Twilio Media Streams).`);
  }

  return trimmed;
}

function loadEnv() {
  const errors = [];
  let port = 3000;
  let publicWssUrl = '';
  let validateTwilioSignature = false;

  try {
    port = parsePort(process.env.PORT, 3000);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    publicWssUrl = validateWssUrl(process.env.PUBLIC_WSS_URL);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    validateTwilioSignature = parseBoolean(process.env.VALIDATE_TWILIO_SIGNATURE, false);
  } catch (err) {
    errors.push(err.message);
  }

  const deepgramApiKey = (process.env.DEEPGRAM_API_KEY || '').trim();
  const twilioAccountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();

  if (validateTwilioSignature && !twilioAuthToken) {
    errors.push('TWILIO_AUTH_TOKEN is required when VALIDATE_TWILIO_SIGNATURE=true');
  }

  if (errors.length > 0) {
    throw new Error(`Environment configuration error:\n - ${errors.join('\n - ')}`);
  }

  return Object.freeze({
    port,
    publicWssUrl,
    twilioAccountSid,
    twilioAuthToken,
    deepgramApiKey,
    validateTwilioSignature,
  });
}

module.exports = loadEnv();
