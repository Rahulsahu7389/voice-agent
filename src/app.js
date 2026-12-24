const express = require('express');
const voiceRoutes = require('./routes/voice.routes');
const adminRoutes = require('./routes/admin.routes');
const logger = require('./utils/logger');

function createApp() {
  const app = express();

  // Trust reverse proxy headers (e.g., ngrok) so external protocol/host resolve accurately.
  app.set('trust proxy', true);
  app.disable('x-powered-by');

  // Twilio sends webhook payloads as application/x-www-form-urlencoded.
  app.use(express.urlencoded({ extended: false }));

  app.use('/', voiceRoutes);
  app.use('/admin', adminRoutes);

  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not Found');
  });

  app.use((err, req, res, _next) => {
    logger.error('Unhandled HTTP error', {
      method: req.method,
      path: req.originalUrl,
      error: err.message,
    });
    res.status(500).type('text/plain').send('Internal Server Error');
  });

  return app;
}

module.exports = createApp;
