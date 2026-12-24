const express = require('express');
const env = require('../config/env');
const staffCache = require('../services/staff-cache.service');
const dispatchService = require('../services/dispatch.service');
const logger = require('../utils/logger');

const router = express.Router();

function requireAdminKey(req, res, next) {
  if (!env.adminApiKey) {
    return next();
  }

  const provided = req.get('X-Admin-Key');
  if (!provided || provided !== env.adminApiKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

router.use(express.json());
router.use(requireAdminKey);

router.get('/staff', async (_req, res, next) => {
  try {
    const list = await staffCache.getAllStaff();
    res.json({ staff: list });
  } catch (err) {
    next(err);
  }
});

router.patch('/staff/:staffId', async (req, res, next) => {
  try {
    const { staffId } = req.params;
    const { isActive } = req.body || {};

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'Body must include boolean field "isActive".' });
    }

    const updated = await dispatchService.setStaffActiveStatus(staffId, isActive);
    if (!updated) {
      return res.status(404).json({ error: `Staff member "${staffId}" not found.` });
    }

    logger.info('Admin updated staff availability', { staffId, isActive });
    return res.json({ staff: updated });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
