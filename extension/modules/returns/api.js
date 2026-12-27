/**
 * Reclaim Returns API Client
 * Handles communication with the backend API for extraction operations.
 *
 * Note: This file is loaded via importScripts in the service worker.
 * getAuthToken is available globally from auth.js which is loaded first.
 */

// API URL from centralized config (loaded via importScripts before this file)
const API_BASE_URL = CONFIG.API_BASE_URL;

/**
 * SEC-014: Validate that response came from expected API origin
 * Prevents MITM attacks where responses could be intercepted and modified
 * @param {Response} response - Fetch response object
 * @throws {Error} If response origin doesn't match expected API
 */
function validateResponseOrigin(response) {
  const responseUrl = new URL(response.url);
  const expectedUrl = new URL(API_BASE_URL);

  if (responseUrl.origin !== expectedUrl.origin) {
    console.error(`SEC-014: Response origin mismatch. Expected ${expectedUrl.origin}, got ${responseUrl.origin}`);
    throw new Error('Response origin validation failed - possible security issue');
  }
}

/**
 * Get headers with authentication token
 * @returns {Promise<Object>} Headers object with Authorization
 */
async function getAuthHeaders() {
  const token = await getAuthToken();
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };
}

// Field limits of ExtractEmail in reclaim/api/routes/extract.py. The server
// rejects the whole batch if one field is over, so trim before sending.
// test_extract_route.py checks that both sides agree.
const MAX_FIELD_CHARS = {
  from_address: 500,
  subject: 2000,
  body: 50000,
  body_html: 500000,
};

/**
 * Shorten an email's fields to what the server accepts.
 * @param {Object} email
 * @returns {Object} A copy with no field over its limit
 */
function trimToServerLimits(email) {
  const trimmed = { ...email };
  for (const [field, max] of Object.entries(MAX_FIELD_CHARS)) {
    if (trimmed[field]?.length > max) {
      // An emoji is two characters here. The server also rejects half of one,
      // so drop a first half left dangling at the cut.
      trimmed[field] = trimmed[field].slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
    }
  }
  return trimmed;
}

/**
 * Process a batch of emails through the stateless extraction pipeline.
 * Sends all emails in one request for cross-email dedup and cancellation suppression.
 * No data is persisted on the server — results are returned as JSON.
 *
 * @param {Array<{email_id: string, from_address: string, subject: string, body: string, body_html?: string, received_at?: string}>} emails
 * @returns {Promise<{success: boolean, cards: Object[], failed_ids: string[], over_limit_ids: string[], stats: Object}>}
 *   failed_ids and over_limit_ids are emails the server could not check. They
 *   have no answer yet and must be sent again; every other email is done.
 */
async function processEmailBatch(emails) {
  const headers = await getAuthHeaders();

  const response = await fetch(`${API_BASE_URL}/api/extract`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ emails: emails.map(trimToServerLimits) }),
  });

  validateResponseOrigin(response);

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to extract email batch: ${response.status} ${errorText}`);
  }

  const data = await response.json();

  // Adapt response format: extract successful cards into a flat list
  // for backward compatibility with scanner.js expectations
  const cards = data.results
    .filter(r => r.success && r.card)
    .map(r => r.card);

  const idsToRetry = (reason) => data.results
    .filter(r => r.retry_reason === reason)
    .map(r => r.email_id);

  return {
    success: true,
    cards,
    failed_ids: idsToRetry('error'),
    over_limit_ids: idsToRetry('daily_limit'),
    stats: {
      total: data.stats.total,
      rejected_filter: data.stats.rejected_filter,
      rejected_classifier: data.stats.rejected_classifier,
      rejected_empty: data.stats.rejected_empty,
      cards_created: data.stats.cards_extracted,
      cards_merged: 0,
      daily_limit_resets_in_s: data.stats.daily_limit_resets_in_s ?? null,
    },
  };
}

