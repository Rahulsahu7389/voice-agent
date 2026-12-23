const twilio = require('twilio');
const env = require('../config/env');
const logger = require('../utils/logger');

const VoiceResponse = twilio.twiml.VoiceResponse;

function handleIncomingVoice(req, res) {
  const callSid = req.body && req.body.CallSid ? String(req.body.CallSid) : undefined;
  const callStatus = req.body && req.body.CallStatus ? String(req.body.CallStatus) : undefined;

  logger.info('Incoming Twilio voice webhook received', {
    callSid,
    callStatus,
    relayUrl: env.publicWssUrl,
  });

  const twiml = new VoiceResponse();
  const connect = twiml.connect();
  connect.conversationRelay({
    url: env.publicWssUrl,
    welcomeGreeting: 'Connected. Say something and I will repeat it back.',
  });

  res.type('text/xml');
  res.status(200).send(twiml.toString());
}

module.exports = {
  handleIncomingVoice,
};
