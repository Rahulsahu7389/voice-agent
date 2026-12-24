const { getCollections } = require('../db/mongo');
const logger = require('../utils/logger');

const STAFF_CACHE_TTL_MS = 30 * 1000;

let cachedStaff = null;
let cacheExpiresAt = 0;

function invalidateStaffCache() {
  cachedStaff = null;
  cacheExpiresAt = 0;
  logger.info('Staff roster cache invalidated');
}

async function refreshStaffCache() {
  const { staff } = getCollections();
  const docs = await staff
    .find(
      {},
      {
        projection: {
          _id: 1,
          name: 1,
          category: 1,
          isActive: 1,
          hostelZones: 1,
          shiftSlotIds: 1,
          updatedAt: 1,
        },
      }
    )
    .toArray();

  cachedStaff = docs;
  cacheExpiresAt = Date.now() + STAFF_CACHE_TTL_MS;
  return docs;
}

async function getAllStaff() {
  if (cachedStaff && Date.now() < cacheExpiresAt) {
    return cachedStaff;
  }
  return refreshStaffCache();
}

async function getActiveStaffByCategory(category, hostelBlock = null) {
  const allStaff = await getAllStaff();
  const normalizedBlock = hostelBlock ? String(hostelBlock).toUpperCase().trim() : null;

  return allStaff.filter((member) => {
    if (!member.isActive || member.category !== category) {
      return false;
    }
    if (
      normalizedBlock &&
      Array.isArray(member.hostelZones) &&
      member.hostelZones.length > 0 &&
      !member.hostelZones.includes(normalizedBlock)
    ) {
      return false;
    }
    return true;
  });
}

module.exports = {
  STAFF_CACHE_TTL_MS,
  getAllStaff,
  getActiveStaffByCategory,
  refreshStaffCache,
  invalidateStaffCache,
};
