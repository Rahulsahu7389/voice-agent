function formatMeta(meta) {
  if (!meta || typeof meta !== 'object') {
    return '';
  }

  const entries = Object.entries(meta).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) {
    return '';
  }

  const parts = entries.map(([key, value]) => {
    if (typeof value === 'object') {
      return `${key}=${JSON.stringify(value)}`;
    }
    return `${key}=${value}`;
  });

  return ` | ${parts.join(' ')}`;
}

function log(level, event, meta = {}) {
  const timestamp = new Date().toISOString();
  const { callSid, streamSid, ...rest } = meta;
  const contextParts = [];

  if (callSid) contextParts.push(`callSid=${callSid}`);
  if (streamSid) contextParts.push(`streamSid=${streamSid}`);

  const context = contextParts.length > 0 ? ` [${contextParts.join(' ')}]` : '';
  const line = `[${timestamp}] [${level}]${context} ${event}${formatMeta(rest)}`;

  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function transcript({ callSid, text, isFinal, speechFinal, confidence, callElapsedMs }) {
  const tag = isFinal ? 'FINAL' : 'INTERIM';
  const details = [];

  if (typeof speechFinal === 'boolean') {
    details.push(`speech_final=${speechFinal}`);
  }
  if (typeof confidence === 'number') {
    details.push(`confidence=${confidence.toFixed(3)}`);
  }
  if (typeof callElapsedMs === 'number') {
    details.push(`callElapsedMs=${callElapsedMs}`);
  }

  const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  console.log(`\n[CALL ${callSid || 'UNKNOWN'}]\n[${tag}] ${text}${suffix}\n`);
}

module.exports = {
  info: (event, meta) => log('INFO', event, meta),
  warn: (event, meta) => log('WARN', event, meta),
  error: (event, meta) => log('ERROR', event, meta),
  transcript,
};
