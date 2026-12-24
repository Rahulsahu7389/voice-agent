const dotenv = require('dotenv');

dotenv.config();

function parseBoolean(name, value, defaultValue) {
  if (value === undefined || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean value for ${name}: "${value}". Expected "true" or "false".`);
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
    throw new Error(`Invalid PUBLIC_WSS_URL protocol "${parsed.protocol}". Expected "wss:".`);
  }

  return trimmed;
}

function validateTimezone(rawTz) {
  const tz = (rawTz || 'Asia/Kolkata').trim();
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Invalid CAMPUS_TIMEZONE: "${tz}". Must be a valid IANA timezone (e.g., "Asia/Kolkata").`);
  }
}

function loadEnv() {
  const errors = [];
  let port = 3000;
  let publicWssUrl = '';
  let validateTwilioSignature = false;
  let enableSms = false;
  let campusTimezone = 'Asia/Kolkata';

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
    validateTwilioSignature = parseBoolean(
      'VALIDATE_TWILIO_SIGNATURE',
      process.env.VALIDATE_TWILIO_SIGNATURE,
      false
    );
  } catch (err) {
    errors.push(err.message);
  }

  try {
    enableSms = parseBoolean('ENABLE_SMS', process.env.ENABLE_SMS, false);
  } catch (err) {
    errors.push(err.message);
  }

  try {
    campusTimezone = validateTimezone(process.env.CAMPUS_TIMEZONE);
  } catch (err) {
    errors.push(err.message);
  }

  const twilioAccountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const twilioSmsFrom = (process.env.TWILIO_SMS_FROM || '').trim();
  const wardenPhone = (process.env.WARDEN_PHONE || '').trim();

  const mongodbUri = (process.env.MONGODB_URI || '').trim();
  const mongodbDbName = (process.env.MONGODB_DB_NAME || 'hostel_dispatch').trim();

  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();
  const groqModel = (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim();
  const groqReasoningEffort = (process.env.GROQ_REASONING_EFFORT || 'low').trim();
  const groqReasoningFormat = (process.env.GROQ_REASONING_FORMAT || 'hidden').trim();

  const adminApiKey = (process.env.ADMIN_API_KEY || '').trim();

  if (validateTwilioSignature && !twilioAuthToken) {
    errors.push('TWILIO_AUTH_TOKEN is required when VALIDATE_TWILIO_SIGNATURE=true');
  }

  if (!mongodbUri) {
    errors.push('Missing required environment variable: MONGODB_URI');
  }

  if (!groqApiKey) {
    errors.push('Missing required environment variable: GROQ_API_KEY');
  }

  const allowedEfforts = new Set(['none', 'default', 'low', 'medium', 'high']);
  if (!allowedEfforts.has(groqReasoningEffort)) {
    errors.push(`Invalid GROQ_REASONING_EFFORT: "${groqReasoningEffort}".`);
  }

  const allowedFormats = new Set(['hidden', 'raw', 'parsed']);
  if (!allowedFormats.has(groqReasoningFormat)) {
    errors.push(`Invalid GROQ_REASONING_FORMAT: "${groqReasoningFormat}".`);
  }
  if (groqReasoningFormat === 'raw') {
    errors.push('GROQ_REASONING_FORMAT="raw" is incompatible with tool calling on Groq; use "hidden" or "parsed".');
  }

  if (errors.length > 0) {
    throw new Error(`Environment configuration error:\n - ${errors.join('\n - ')}`);
  }

  return Object.freeze({
    port,
    publicWssUrl,
    twilioAccountSid,
    twilioAuthToken,
    twilioSmsFrom,
    wardenPhone,
    validateTwilioSignature,
    enableSms,
    mongodbUri,
    mongodbDbName,
    groqApiKey,
    groqModel,
    groqReasoningEffort,
    groqReasoningFormat,
    campusTimezone,
    adminApiKey,
  });
}

module.exports = loadEnv();
