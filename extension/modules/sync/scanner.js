/**
 * Gmail Purchase Email Scanner
 *
 * Scans Gmail for purchase emails and processes them through the pipeline.
 * Uses Gmail's category:purchases for high-recall initial fetch.
 *
 * Scan Strategy:
 * - Fetches metadata first (cheap), body only when needed
 * - Skips already-processed emails
 * - Uses internalDate for incremental scanning
 * - Respects rate limits with delays between requests
 */

const SCANNER_LOG_PREFIX = '[ReturnWatch:Scanner]';

/**
 * Broadcast scan progress to active Gmail tabs so the sidebar can display it.
 * Non-blocking — silently ignores errors if no tab is listening.
 */
function broadcastScanProgress(progress) {
  // refreshState is defined in refresh.js (loaded in same service worker)
  if (typeof refreshState !== 'undefined' && refreshState.gmailTabId) {
    chrome.tabs.sendMessage(refreshState.gmailTabId, {
      type: 'SCAN_PROGRESS_NOTIFICATION',
      ...progress,
    }).catch(() => {});
  }
}

// ============================================================
// CONSTANTS
// ============================================================

/**
 * Gmail API base URL.
 */
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

const API_REQUEST_DELAY = CONFIG.API_REQUEST_DELAY_MS;
const MAX_MESSAGES_PER_QUERY = CONFIG.MAX_MESSAGES_PER_QUERY;

/** Gmail's own Purchases category. These emails go to the backend. */
const PURCHASE_SEARCH_QUERY = 'category:purchases';

/**
 * Cancellations and refunds, which Gmail often files outside Purchases. This
 * matches any email with such a subject, a cancelled doctor's appointment
 * included, so what only this search finds is read here and never uploaded.
 */
const CANCELLATION_SEARCH_QUERY =
  'subject:(cancelled OR canceled OR cancellation OR "refund issued")';

// ============================================================
// CANCELLATION DETECTION
// ============================================================

/**
 * Cancellation signal keywords — moved here from classifier.js since the
 * classifier is no longer loaded at runtime (stateless migration).
 */
const CANCELLATION_SUBJECT_KEYWORDS = [
  'cancelled',
  'cancellation',
  'advance refund issued',
  'refund issued',
];

const CANCELLATION_BODY_KEYWORDS = [
  'your order was cancelled',
  'has been cancelled',
  'item cancelled successfully',
  'being returned to us by the carrier',
  'we\'ve issued your refund',
  'we have issued your refund',
];

/** Says that a cancellation did not go through. */
const CANCELLATION_FAILED_RE = new RegExp([
  "(?:could|can|was|were)(?: ?not|n't) (?:be )?cancel",
  "can't (?:be )?cancel",
  "(?:has|have)(?: not|n't) been cancel",
  '(?:unable|not able|too late) to cancel',
  'cancellation (?:request )?(?:was |has been )?(?:declined|denied|rejected|failed|unsuccessful)',
].join('|'));

/**
 * Amazon order number pattern: 3-7-7 digits.
 */
const AMAZON_ORDER_RE = /\b\d{3}-\d{7}-\d{7}\b/g;

/**
 * Order numbers that only the body of a cancellation email names. The body can
 * also mention other orders, one item, or a request that is still open, so this
 * needs a sentence that says an order was cancelled. A cancelled order that
 * stays in the list is a nuisance; a real one that disappears is a missed return.
 *
 * @param {string} subject - In lowercase, like the body
 * @param {string} body
 * @returns {string[]}
 */
function findCancelledOrdersInBody(subject, body) {
  const isAboutWholeOrder = (text) =>
    /\border\b/.test(text) && !/\b(?:items?|if|once|when|unless)\b/.test(text);
  const sentences = body.split(/[.!?] /).filter(sentence => isAboutWholeOrder(sentence)
    && /\b(?:been|was|is|is now|we|we've|we have|successfully) cancelled\b/.test(sentence));
  if (isAboutWholeOrder(subject) && subject.includes('cancelled')) sentences.push(subject);
  if (sentences.length === 0) return [];

  const named = sentences.join(' ').match(AMAZON_ORDER_RE);
  if (named) return named;
  const mentioned = [...new Set(body.match(AMAZON_ORDER_RE))];
  return mentioned.length === 1 ? mentioned : [];
}

/**
 * Detect cancelled order numbers from collected email metadata.
 *
 * Scans subjects and snippets for cancellation/refund signals, then takes the
 * Amazon order numbers from there, or else from the body.
 * This is free (no API calls) and deterministic.
 *
 * @param {Array<{id: string, subject: string, snippet: string, body?: string}>} emailMetas
 * @returns {Set<string>} Set of cancelled order number strings
 */
function detectCancelledOrders(emailMetas) {
  const cancelled = new Set();

  for (const meta of emailMetas) {
    // The keywords use the British spelling and straight apostrophes.
    const normalize = (text) => (text || '').toLowerCase().replace(/\s+/g, ' ')
      .replaceAll('canceled', 'cancelled').replaceAll('’', "'");
    const subject = normalize(meta.subject);
    const combined = `${subject} ${normalize(meta.snippet)}`;
    const body = normalize(meta.body);

    // Check subject for cancellation signals
    let isCancellation = CANCELLATION_SUBJECT_KEYWORDS.some(kw => subject.includes(kw));

    // Check snippet for body-level cancellation signals
    if (!isCancellation) {
      isCancellation = CANCELLATION_BODY_KEYWORDS.some(kw => combined.includes(kw));
    }

    if (!isCancellation || CANCELLATION_FAILED_RE.test(`${combined} ${body}`)) continue;

    const orderNumbers = combined.match(AMAZON_ORDER_RE) || findCancelledOrdersInBody(subject, body);
    if (orderNumbers.length > 0) {
      for (const orderNum of orderNumbers) {
        cancelled.add(orderNum);
      }
      console.log(SCANNER_LOG_PREFIX, 'CANCELLATION_DETECTED', meta.id, 'orders:', orderNumbers);
    }
  }

  return cancelled;
}

/**
 * Suppress orders in IndexedDB that match cancelled order numbers.
 *
 * @param {Set<string>} cancelledOrderNumbers - Order numbers to cancel
 * @returns {Promise<number>} Number of orders suppressed
 */
async function suppressCancelledOrders(cancelledOrderNumbers) {
  let suppressed = 0;

  for (const orderNum of cancelledOrderNumbers) {
    const result = await cancelOrderByOrderId(orderNum);
    if (result) {
      suppressed++;
      console.log(SCANNER_LOG_PREFIX, 'SUPPRESSED_ORDER', orderNum,
        'merchant:', result.merchant_display_name);
    }
  }

  return suppressed;
}

// ============================================================
// GMAIL API HELPERS
// ============================================================

/**
 * Gmail API error reasons that indicate a transient condition worth retrying,
 * per https://developers.google.com/workspace/gmail/api/guides/handle-errors
 */
const RETRYABLE_GMAIL_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'backendError',
]);

/**
 * Classify a Gmail API error response as retryable or terminal.
 *
 * @param {number} status - HTTP status code
 * @param {Object|null} bodyJson - Parsed error response body, or null if
 *   parsing failed / wasn't attempted
 * @returns {{retryable: boolean, reason: string}}
 */
function classifyGmailError(status, bodyJson) {
  const reason = bodyJson?.error?.errors?.[0]?.reason || null;

  if (reason && RETRYABLE_GMAIL_REASONS.has(reason)) {
    return { retryable: true, reason };
  }
  if (reason) {
    // A specific reason we recognize but didn't list as retryable
    // (e.g. insufficientPermissions, notFound) — terminal.
    return { retryable: false, reason };
  }

  // No parsed reason available — fall back to status code.
  if (status === 429 || status >= 500) {
    return { retryable: true, reason: `http_${status}` };
  }
  return { retryable: false, reason: `http_${status}` };
}

/**
 * Compute the backoff delay (in ms) before the next retry attempt, using
 * exponential growth with full jitter: a random value between 0 and
 * min(base * 2^attempt, max). Does not sleep itself — gmailRequest()
 * awaits setTimeout separately using this value.
 */
function gmailRetryDelay(attempt) {
  const base = CONFIG.GMAIL_RETRY_BASE_MS;
  const max = CONFIG.GMAIL_RETRY_MAX_MS;
  const exponential = Math.min(base * Math.pow(2, attempt), max);
  // Full jitter: a random delay between 0 and the exponential value.
  return Math.random() * exponential;
}

/**
 * Make an authenticated Gmail API request, retrying retryable errors with
 * exponential backoff + jitter.
 *
 * @param {string} endpoint - API endpoint (relative to base)
 * @param {string} token - OAuth token
 * @param {Object} [options] - Fetch options
 * @returns {Promise<Object>} Response JSON
 */
async function gmailRequest(endpoint, token, options = {}) {
  const url = `${GMAIL_API_BASE}${endpoint}`;
  const maxAttempts = CONFIG.GMAIL_RETRY_MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${token}`,
        ...options.headers,
      },
    });

    if (response.ok) {
      return response.json();
    }

    let bodyJson = null;
    try {
      bodyJson = await response.json();
    } catch {
      // Error body wasn't valid JSON — classification falls back to status code.
    }

    const { retryable, reason } = classifyGmailError(response.status, bodyJson);

    if (!retryable || attempt === maxAttempts) {
      const error = new Error(`Gmail API error: ${response.status} (${reason})`);
      error.status = response.status;
      error.retryable = retryable;
      error.reason = reason;
      throw error;
    }

    const retryAfterHeader = response.headers?.get?.('Retry-After');
    const delayMs = retryAfterHeader
      ? parseInt(retryAfterHeader, 10) * 1000
      : gmailRetryDelay(attempt - 1);

    console.warn(SCANNER_LOG_PREFIX, 'RETRYING', endpoint, `attempt=${attempt}/${maxAttempts}`,
      `reason=${reason}`, `delay=${Math.round(delayMs)}ms`);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

/**
 * Search for messages matching a query.
 * Paginates through all results up to maxResults.
 *
 * Throws if a page can't be loaded. Returning what was found so far would look
 * like the complete result, and the scan would then move the date cursor past
 * every message it never saw.
 *
 * @param {string} token - OAuth token
 * @param {string} query - Gmail search query
 * @param {number} [maxResults=500] - Maximum total results across all pages
 * @returns {Promise<Array<{id: string, threadId: string}>>}
 */
async function searchMessages(token, query, maxResults = 500) {
  const allMessages = [];
  let pageToken = null;

  do {
    const pageSize = Math.min(MAX_MESSAGES_PER_QUERY, maxResults - allMessages.length);
    let endpoint = `/messages?q=${encodeURIComponent(query)}&maxResults=${pageSize}`;
    if (pageToken) {
      endpoint += `&pageToken=${pageToken}`;
    }

    const data = await gmailRequest(endpoint, token);
    const messages = data.messages || [];
    allMessages.push(...messages);
    pageToken = data.nextPageToken || null;

    if (pageToken) {
      await new Promise(resolve => setTimeout(resolve, API_REQUEST_DELAY));
    }
  } while (pageToken && allMessages.length < maxResults);

  if (pageToken) {
    console.warn(SCANNER_LOG_PREFIX, 'SEARCH_TRUNCATED', query, `only the newest ${maxResults} are scanned`);
  }
  return allMessages;
}

/**
 * Get message metadata (headers only, no body).
 *
 * @param {string} token - OAuth token
 * @param {string} messageId - Message ID
 * @returns {Promise<Object>} Message metadata
 */
async function getMessageMetadata(token, messageId) {
  return gmailRequest(
    `/messages/${messageId}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
    token
  );
}

/**
 * Get full message (including body).
 *
 * @param {string} token - OAuth token
 * @param {string} messageId - Message ID
 * @returns {Promise<Object>} Full message
 */
async function getFullMessage(token, messageId) {
  return gmailRequest(
    `/messages/${messageId}?format=full`,
    token
  );
}

/**
 * Extract header value from message.
 *
 * @param {Object} message - Gmail message object
 * @param {string} headerName - Header name (case-insensitive)
 * @returns {string} Header value or empty string
 */
function getHeader(message, headerName) {
  const headers = message.payload?.headers || [];
  const header = headers.find(h => h.name.toLowerCase() === headerName.toLowerCase());
  return header?.value || '';
}

/**
 * Decode base64url encoded string.
 *
 * @param {string} data - Base64url encoded data
 * @returns {string} Decoded string
 */
function decodeBase64Url(data) {
  try {
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return decodeURIComponent(escape(atob(base64)));
  } catch {
    return '';
  }
}

/**
 * Extract plain text body from message payload.
 *
 * @param {Object} payload - Message payload
 * @returns {string} Plain text body
 */
function extractBodyFromPayload(payload) {
  if (!payload) return '';

  // Plain text part
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }

  // HTML part (strip tags)
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    const html = decodeBase64Url(payload.body.data);
    return html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Multipart: recurse into parts
  if (payload.parts) {
    // Prefer plain text
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain') {
        const text = extractBodyFromPayload(part);
        if (text) return text;
      }
    }
    // Fall back to HTML
    for (const part of payload.parts) {
      const text = extractBodyFromPayload(part);
      if (text) return text;
    }
  }

  return '';
}

/**
 * Extract raw HTML body from message payload.
 * Returns the HTML string without stripping tags, for backend processing.
 *
 * @param {Object} payload - Message payload
 * @returns {string|null} HTML body or null if not found
 */
function extractHtmlBodyFromPayload(payload) {
  if (!payload) return null;

  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }

  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
      // Recurse into nested multipart
      const html = extractHtmlBodyFromPayload(part);
      if (html) return html;
    }
  }

  return null;
}

// ============================================================
// PIPELINE INTEGRATION (via backend API)
// ============================================================

/**
 * Extract order number from text using common patterns.
 * Handles cases where backend didn't extract order_number but it's in item_summary.
 *
 * @param {string} text - Text to search
 * @returns {string|null} Extracted order number or null
 */
function extractOrderNumber(text) {
  if (!text) return null;

  const patterns = [
    // Amazon format: 123-1234567-1234567
    /\b(\d{3}-\d{7}-\d{7})\b/,
    // Generic: Order #ABC123 or Order #: ABC123
    /order\s*#\s*:?\s*([A-Z0-9][-A-Z0-9]{3,20})/i,
    // Confirmation #ABC123
    /confirmation\s*[#:]\s*([A-Z0-9][-A-Z0-9]{3,20})/i,
    // For/regarding ABC123 at end of string
    /(?:for|regarding)\s+#?\s*([A-Z0-9][-A-Z0-9]{4,20})\s*$/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1].toUpperCase();
    }
  }
  return null;
}

/**
 * Normalize merchant domain to canonical form.
 * Handles cases where same merchant uses multiple domains/subdomains.
 *
 * @param {string} domain - Raw domain
 * @returns {string} Normalized domain
 */
function normalizeMerchantDomain(domain) {
  if (!domain) return 'unknown';

  let normalized = domain.toLowerCase().trim();

  // Remove common prefixes
  normalized = normalized.replace(/^(www\.|shop\.|store\.|mail\.|email\.|orders?\.)/, '');

  // Domain aliases - map variants to canonical domain
  const aliases = {
    'iliabeauty.com': 'ilia.com',
    'shopifyemail.com': null,  // Will use merchant name instead
    'postmarkapp.com': null,
    'sendgrid.net': null,
    'mailchimp.com': null,
    'klaviyo.com': null,
  };

  if (aliases[normalized] !== undefined) {
    return aliases[normalized];
  }

  return normalized;
}

/**
 * Generate a deterministic order key for client-side deduplication.
 * Uses merchant_domain + order_number when available, falls back to
 * merchant_domain + item_summary hash.
 *
 * @param {Object} card - ReturnCardResponse from backend
 * @returns {string} Deterministic order key
 */
function generateOrderKey(card) {
  // Normalize domain, fall back to merchant name for email service domains
  let domain = normalizeMerchantDomain(card.merchant_domain);
  if (!domain) {
    domain = (card.merchant || 'unknown').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  // Primary: merchant + order_number (most reliable)
  let orderNum = card.order_number;

  // Fallback: try to extract order number from item_summary
  // (handles cases where backend didn't extract it but it's in the text)
  if (!orderNum) {
    orderNum = extractOrderNumber(card.item_summary);
  }

  if (orderNum) {
    return `${domain}::${orderNum.toUpperCase()}`;
  }

  // Fallback: merchant + item_summary hash (for orders without order numbers)
  const summary = (card.item_summary || '').toLowerCase().trim();
  if (summary) {
    // Simple hash: first 40 chars alphanumeric + length
    const hash = summary.substring(0, 40).replace(/[^a-z0-9]/g, '') + summary.length;
    return `${domain}::item::${hash}`;
  }

  // Last resort: use backend ID (won't dedup, but rare)
  return card.id;
}

/**
 * Convert a backend ReturnCardResponse to the extension's Order model.
 *
 * @param {Object} card - ReturnCardResponse from POST /api/returns/process
 * @param {string} user_id - Authenticated user ID
 * @returns {Order}
 */
function convertReturnCardToOrder(card, user_id) {
  const now = new Date().toISOString();

  // Compute normalized merchant identity for entity resolution.
  // Delegates to computeNormalizedMerchant() (store.js) — single source of truth.
  const tempOrder = {
    merchant_domain: card.merchant_domain,
    merchant_display_name: card.merchant,
  };
  const normalizedMerchant = computeNormalizedMerchant(tempOrder) || 'unknown';

  return {
    order_key: generateOrderKey(card),
    user_id,
    merchant_domain: card.merchant_domain || '',
    merchant_display_name: card.merchant || '',
    normalized_merchant: normalizedMerchant,
    order_id: card.order_number || undefined,
    purchase_date: card.order_date || now,
    delivery_date: card.delivery_date || undefined,
    return_by_date: card.return_by_date || undefined,
    deadline_confidence: card.confidence || 'unknown',
    item_summary: card.item_summary || '',
    amount: card.amount || undefined,
    currency: card.currency || 'USD',
    evidence_quote: card.evidence_snippet || undefined,
    return_portal_link: card.return_portal_link || undefined,
    order_status: card.status === 'returned' ? 'returned'
      : card.status === 'dismissed' ? 'dismissed'
      : 'active',
    source_email_ids: card.source_email_ids || [],
    match_time: card.order_date || now,
    created_at: card.created_at || now,
    updated_at: card.updated_at || now,
  };
}

// Single-email processing removed — all extraction goes through batch endpoint.

// ============================================================
// MAIN SCANNER
// ============================================================

/**
 * Build the Gmail search date constraint. Always bounds to the last
 * `window_days`. When an incremental cursor is provided (non-zero), also
 * excludes already-scanned messages at the query level (via
 * `after:<epoch_seconds>`) instead of fetching metadata for them only to
 * discard them client-side. Gmail accepts `after:`/`before:` as Unix
 * seconds directly, which avoids the PST-midnight interpretation the
 * YYYY/MM/DD form uses.
 *
 * @param {number} window_days
 * @param {number} lastScanInternalDateMs - 0 to skip the cursor
 * @returns {string}
 */
function buildDateQuery(window_days, lastScanInternalDateMs) {
  let query = `newer_than:${window_days}d`;
  if (lastScanInternalDateMs) {
    const afterSeconds = Math.floor(lastScanInternalDateMs / 1000);
    query += ` after:${afterSeconds}`;
  }
  return query;
}

/**
 * Will Gmail never return this message, however often we ask? True when it was
 * deleted or its ID is invalid. Anything else (no connection, rate limit,
 * expired sign-in) says nothing about the message itself.
 *
 * @param {Error} error - Thrown by gmailRequest()
 * @returns {boolean}
 */
function isMessageGone(error) {
  return error.status === 404 || error.status === 400;
}

/**
 * Remember emails that could not be checked, so a later scan tries them again
 * even after the date cursor has moved past them. Waits twice as long after
 * each failure, and gives up after CONFIG.RETRY_MAX_ATTEMPTS.
 *
 * @param {string[]} emailIds
 * @param {Object<string, RetryEntry>} queue - Retry queue as this scan loaded it
 * @param {Set<string>} [localOnlyIds] - Emails that must never be uploaded
 * @returns {Promise<void>}
 */
async function queueForRetry(emailIds, queue, localOnlyIds = new Set()) {
  const entries = {};
  for (const id of emailIds) {
    const attempts = (queue[id]?.attempts || 0) + 1;
    if (attempts >= CONFIG.RETRY_MAX_ATTEMPTS) {
      console.warn(SCANNER_LOG_PREFIX, 'RETRY_GIVE_UP', id, `after ${attempts} attempts`);
      await markEmailProcessed(id);
      continue;
    }
    const waitMs = CONFIG.RETRY_BASE_MS * 2 ** (attempts - 1);
    entries[id] = { attempts, retry_at: Date.now() + waitMs };
    if (localOnlyIds.has(id)) entries[id].local_only = true;
  }
  if (Object.keys(entries).length > 0) {
    await addToRetryQueue(entries);
  }
}

/**
 * Scan Gmail for purchase emails and process them as a batch.
 *
 * Flow:
 * 1. Collect — Loop through messages, apply local filter, fetch body for those that pass
 * 2. Batch send — Send all collected emails to POST /api/returns/process-batch
 * 3. Store — Clear stale orders, upsert each returned card into local storage
 * 4. Post-scan — Cancel stored orders that a cancellation email names
 *
 * @param {Object} options
 * @param {number} [options.window_days=14] - How many days back to scan
 * @param {boolean} [options.incremental=true] - Use incremental scanning
 * @returns {Promise<ScanResult>}
 */
async function scanPurchases(options = {}) {
  const {
    window_days = 14,
    incremental = true,
  } = options;

  console.log(SCANNER_LOG_PREFIX, '='.repeat(60));
  console.log(SCANNER_LOG_PREFIX, 'SCAN_START', `window=${window_days}d, incremental=${incremental}`);
  console.log(SCANNER_LOG_PREFIX, '='.repeat(60));

  const startTime = Date.now();
  beginResolutionStats();

  try {
  // Get auth token with mid-scan refresh support.
  // OAuth tokens expire after 1 hour; long scans over many emails can exceed
  // that. Re-obtain the token every 45 minutes to stay well within the window.
  const TOKEN_REFRESH_INTERVAL_MS = 45 * 60 * 1000;
  let _scanToken = await getAuthToken();
  let _tokenObtainedAt = Date.now();
  if (!_scanToken) {
    throw new Error('No auth token available');
  }

  const getValidToken = async () => {
    if (Date.now() - _tokenObtainedAt > TOKEN_REFRESH_INTERVAL_MS) {
      console.log(SCANNER_LOG_PREFIX, 'TOKEN_REFRESH', 'refreshing token mid-scan');
      _scanToken = await getAuthToken({ forceRefresh: true });
      _tokenObtainedAt = Date.now();
      if (!_scanToken) {
        throw new Error('Token refresh failed mid-scan');
      }
    }
    return _scanToken;
  };

  // SEC-002: Get authenticated user ID (never use default_user)
  const user_id = await getAuthenticatedUserId();

  // Get last scan state for incremental
  const lastScan = await getLastScanState();

  // Build date constraint for query. When incremental and a cursor exists,
  // this excludes already-scanned messages at the query level — see
  // buildDateQuery() below.
  const dateQuery = buildDateQuery(window_days, incremental ? lastScan.internal_date_ms : 0);

  // Collect all message IDs to process
  const allMessageIds = new Set();
  // Found by the cancellation search only: read here, never uploaded.
  const localOnlyIds = new Set();

  for (const baseQuery of [PURCHASE_SEARCH_QUERY, CANCELLATION_SEARCH_QUERY]) {
    const query = `${baseQuery} ${dateQuery}`;
    console.log(SCANNER_LOG_PREFIX, 'SEARCH', query);

    const messages = await searchMessages(await getValidToken(), query);
    console.log(SCANNER_LOG_PREFIX, 'FOUND', messages.length, 'messages');

    for (const msg of messages) {
      if (baseQuery === CANCELLATION_SEARCH_QUERY && !allMessageIds.has(msg.id)) {
        localOnlyIds.add(msg.id);
      }
      allMessageIds.add(msg.id);
    }

    // Rate limiting
    await new Promise(resolve => setTimeout(resolve, API_REQUEST_DELAY));
  }

  // Emails earlier scans could not check. Those that are due join this scan;
  // the others are left alone, even if the search just returned them again.
  const retryQueue = await getRetryQueue();
  for (const [id, entry] of Object.entries(retryQueue)) {
    if (entry.retry_at <= startTime) {
      allMessageIds.add(id);
      if (entry.local_only) localOnlyIds.add(id);
    } else {
      allMessageIds.delete(id);
    }
  }

  console.log(SCANNER_LOG_PREFIX, 'TOTAL_UNIQUE', allMessageIds.size, 'messages');

  // 'large' is a fact (candidate count vs. the per-cycle cap), not a time
  // estimate — broadcast once, before any of the expensive per-email work
  // below begins, so onboarding can show an honest notice immediately.
  broadcastScanProgress({
    phase: 'sizing',
    total: allMessageIds.size,
    large: allMessageIds.size > CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE,
  });

  let isPauseSet = Date.now() < await getScanPausedUntil();

  const stats = {
    total: allMessageIds.size,
    processed: 0,
    skipped: 0,
    blocked: 0,
    orders_created: 0,
    orders_cancelled: 0,
    // Emails this scan could not check.
    errors: 0,
    // Emails in the retry queue, from this scan or an earlier one — surfaced to
    // the UI so an incomplete check isn't shown as a confident "no purchases".
    awaiting_retry: 0,
    // True when this scan did not get through all candidates.
    capped: false,
    // Set when the scan stopped early because the backend can't check any
    // email right now, and whether that is because of the daily AI limit.
    paused_until: null,
    daily_limit_reached: false,
  };

  // ---- Phase 1: Collect emails that pass local filter ----
  const emailsForBackend = [];
  const emailMetas = [];
  let liveChecked = 0;

  for (const messageId of allMessageIds) {
    // Cap the expensive half of this loop (full body fetch + backend
    // hand-off) per invocation, so a large backlog survives across
    // multiple scan cycles. The cheap metadata+filter pass above this
    // check still runs for every candidate — that's what lets
    // isEmailProcessed() correctly skip already-done messages on a
    // resumed cycle without needing a second date cursor.
    if (emailsForBackend.length >= CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE) {
      stats.capped = true;
      break;
    }

    // Live progress during the slow per-message loop (metadata + body
    // fetch, including any rate-limit retries) — without this, the status
    // bar shows a frozen total (stats.total never changes here) for
    // however long this loop takes, then jumps once batch-sending starts.
    liveChecked++;
    broadcastScanProgress({
      phase: 'processing',
      checked: liveChecked,
      total: stats.total,
      found: 0,
    });

    try {
      // Get message metadata
      const message = await getMessageMetadata(await getValidToken(), messageId);

      const subject = getHeader(message, 'Subject');
      const from_address = getHeader(message, 'From');
      const snippet = message.snippet || '';
      const receivedAt = message.internalDate
        ? new Date(parseInt(message.internalDate)).toISOString()
        : null;

      // Collect for local cancellation detection
      const emailMeta = { id: messageId, subject, snippet };
      emailMetas.push(emailMeta);

      // Check incremental: skip if older than last scan, unless we came back for it
      if (incremental && lastScan.internal_date_ms && !(messageId in retryQueue)) {
        const msgDate = parseInt(message.internalDate || '0');
        if (msgDate < lastScan.internal_date_ms) {
          stats.skipped++;
          continue;
        }
      }

      // Read these even if an earlier scan did: when the daily limit holds an
      // order back, it is only stored after its cancellation was first read.
      if (localOnlyIds.has(messageId)) {
        const { payload } = await getFullMessage(await getValidToken(), messageId);
        emailMeta.body = extractBodyFromPayload(payload);
        await markEmailProcessed(messageId);
        stats.processed++;
        continue;
      }

      // Check if already processed
      if (await isEmailProcessed(messageId)) {
        stats.skipped++;
        continue;
      }

      // Local domain filter (free, avoids unnecessary body fetches)
      const filterResult = filterEmail(from_address, subject, snippet);
      if (filterResult.blocked) {
        console.log(SCANNER_LOG_PREFIX, 'FILTER_BLOCKED', messageId, filterResult.reason);
        await markEmailProcessed(messageId);
        stats.blocked++;
        stats.processed++;
        continue;
      }

      // Fetch full email body
      const fullMessage = await getFullMessage(await getValidToken(), messageId);
      const body = extractBodyFromPayload(fullMessage.payload);
      emailMeta.body = body;
      // Also extract HTML body for better extraction
      const body_html = extractHtmlBodyFromPayload(fullMessage.payload);

      if (!body) {
        console.log(SCANNER_LOG_PREFIX, 'SKIP_EMPTY_BODY', messageId);
        await markEmailProcessed(messageId);
        stats.processed++;
        continue;
      }

      emailsForBackend.push({
        email_id: messageId,
        from_address,
        subject,
        body,
        body_html,
        received_at: receivedAt,
        _internal_date_ms: parseInt(message.internalDate || '0'),
      });

      // Rate limiting between Gmail API calls
      await new Promise(resolve => setTimeout(resolve, API_REQUEST_DELAY));

    } catch (error) {
      console.warn(SCANNER_LOG_PREFIX, 'FETCH_FAILED', messageId, error.message);
      if (isMessageGone(error)) {
        await markEmailProcessed(messageId);
        stats.processed++;
      } else {
        await queueForRetry([messageId], retryQueue, localOnlyIds);
        stats.errors++;
      }
    }
  }

  console.log(SCANNER_LOG_PREFIX, 'COLLECT_COMPLETE',
    emailsForBackend.length, 'emails ready for batch processing');

  broadcastScanProgress({
    phase: 'processing',
    checked: liveChecked,
    pending: emailsForBackend.length,
    found: 0,
  });

  // ---- Phase 2+3: Send to backend in chunks, store results after each ----
  const BATCH_CHUNK_SIZE = CONFIG.BATCH_CHUNK_SIZE;
  let batchCards = [];
  const affectedMerchants = new Set();

  if (emailsForBackend.length > 0) {
    // Sort by internalDate ascending so progressive checkpoints can safely
    // advance the date cursor after each chunk (oldest emails processed first)
    emailsForBackend.sort((a, b) => (a._internal_date_ms || 0) - (b._internal_date_ms || 0));

    // Split into chunks to avoid service worker timeout (~5 min limit)
    const chunks = [];
    for (let i = 0; i < emailsForBackend.length; i += BATCH_CHUNK_SIZE) {
      chunks.push(emailsForBackend.slice(i, i + BATCH_CHUNK_SIZE));
    }

    console.log(SCANNER_LOG_PREFIX, 'BATCH_SEND', emailsForBackend.length,
      'emails in', chunks.length, 'chunks of', BATCH_CHUNK_SIZE);

    let failedChunksInARow = 0;

    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const chunkIds = chunk.map(email => email.email_id);
      // Until the backend answers, every email in the chunk counts as failed.
      let failedIds = chunkIds;
      let overLimitIds = [];
      let limitResetsInS = null;

      try {
        console.log(SCANNER_LOG_PREFIX, 'BATCH_CHUNK',
          `${ci + 1}/${chunks.length}`, chunk.length, 'emails');

        const batchResponse = await processEmailBatch(chunk);
        if (!batchResponse.success) {
          throw new Error('success=false');
        }

        const chunkCards = batchResponse.cards || [];
        batchCards.push(...chunkCards);
        stats.orders_created += batchResponse.stats?.cards_created || 0;

        failedIds = [...(batchResponse.failed_ids || [])];

        // Store results immediately so cards appear progressively
        // upsertOrder() preserves user-initiated statuses (returned/dismissed)
        for (const card of chunkCards) {
          try {
            const order = convertReturnCardToOrder(card, user_id);
            await upsertOrder(order);
            if (order.normalized_merchant) {
              affectedMerchants.add(order.normalized_merchant);
            }
          } catch (error) {
            // Try this order's emails again, not the whole batch.
            console.error(SCANNER_LOG_PREFIX, 'SAVE_FAILED', card.id, error.message);
            failedIds.push(...(card.source_email_ids || []));
          }
        }

        overLimitIds = batchResponse.over_limit_ids || [];
        limitResetsInS = batchResponse.stats?.daily_limit_resets_in_s;

        console.log(SCANNER_LOG_PREFIX, 'BATCH_CHUNK_RESULT',
          `${ci + 1}/${chunks.length}`,
          'cards:', chunkCards.length,
          'total:', batchCards.length,
          'failed:', failedIds.length,
          'over limit:', overLimitIds.length);
      } catch (error) {
        console.error(SCANNER_LOG_PREFIX, 'BATCH_CHUNK_ERROR',
          `${ci + 1}/${chunks.length}`, error.message);
      }

      // Only emails that got an answer are done.
      const unanswered = new Set([...failedIds, ...overLimitIds]);
      const answeredIds = chunkIds.filter(id => !unanswered.has(id));
      for (const id of answeredIds) {
        await markEmailProcessed(id);
      }
      await queueForRetry(failedIds, retryQueue);
      stats.processed += answeredIds.length;
      stats.errors += failedIds.length;

      broadcastScanProgress({
        phase: 'processing',
        checked: liveChecked,
        processed: stats.processed,
        found: batchCards.length,
      });

      // Stop when the backend can't check any email right now. Sending the
      // rest would only use up the daily limit on failures. Counting the scan
      // as capped keeps the date cursor in place, so the next one finds the
      // emails that were not sent.
      failedChunksInARow = answeredIds.length === 0 ? failedChunksInARow + 1 : 0;
      stats.daily_limit_reached = overLimitIds.length > 0;
      if (stats.daily_limit_reached || failedChunksInARow >= CONFIG.MAX_FAILED_CHUNKS_IN_A_ROW) {
        const waitMs = limitResetsInS ? limitResetsInS * 1000 : CONFIG.RETRY_BASE_MS;
        stats.paused_until = Date.now() + waitMs;
        stats.capped = true;
        await setScanPausedUntil(stats.paused_until);
        console.warn(SCANNER_LOG_PREFIX, 'SCAN_PAUSED',
          stats.daily_limit_reached ? 'daily AI limit reached' : 'backend not answering',
          'until', new Date(stats.paused_until).toISOString());
        break;
      }

      // A manual scan got through during a pause, so automatic ones can too.
      if (isPauseSet && answeredIds.length > 0) {
        await setScanPausedUntil(0);
        isPauseSet = false;
      }

      // Progressive checkpoint: advance internal_date_ms cursor so a
      // restart skips emails we've already fully processed. Since emails
      // are sorted by date, remaining chunks contain only newer emails.
      // Skipped entirely when this cycle was capped (scanner.js cap logic
      // above) — advancing the cursor here would incorrectly exclude the
      // older, not-yet-collected remainder of the backlog from future
      // scans, the same bug the completion-time checkpoint below guards
      // against.
      if (!stats.capped && ci < chunks.length - 1) {
        // Lowest date in the next chunk. Emails from the retry queue are safe
        // there and can be weeks old, so they must not pull the cursor back.
        const pendingDates = chunks[ci + 1]
          .filter(email => email._internal_date_ms > 0 && !(email.email_id in retryQueue))
          .map(email => email._internal_date_ms);
        if (pendingDates.length > 0) {
          const cursor = Math.min(...pendingDates) - 1;
          await updateLastScanState(Date.now(), cursor, window_days);
          console.log(SCANNER_LOG_PREFIX, 'CHECKPOINT',
            `chunk ${ci + 1}/${chunks.length}`,
            'cursor:', new Date(cursor).toISOString());
        }
      }
    }

    if (batchCards.length > 0) {
      console.log(SCANNER_LOG_PREFIX, 'STORED', batchCards.length, 'orders from',
        chunks.length, 'chunks');
    }
  }

  // ---- Phase 4: Post-scan dedup for legacy duplicates ----
  let dedupResult = null;
  if (affectedMerchants.size > 0) {
    console.log(SCANNER_LOG_PREFIX, 'DEDUP_SWEEP', affectedMerchants.size, 'merchants to check');
    dedupResult = await deduplicateStoredOrders(affectedMerchants);
    if (dedupResult.merged > 0) {
      console.log(SCANNER_LOG_PREFIX, 'DEDUP_RESULT', dedupResult.merged, 'duplicates merged');
    }
  }

  // ---- Phase 5: Post-scan local cancellation detection ----
  const unmatchedIds = []; // cancellations of orders that are not stored
  for (const meta of emailMetas) {
    const cancelledOrders = detectCancelledOrders([meta]);
    const suppressed = await suppressCancelledOrders(cancelledOrders);
    stats.orders_cancelled += suppressed;
    if (suppressed < cancelledOrders.size) unmatchedIds.push(meta.id);
  }

  // The order may be in an email that is still waiting. Read the cancellation
  // again then, or the order would be stored as if nothing had happened.
  const waiting = await getRetryQueue();
  if (Object.values(waiting).some(entry => !entry.local_only)) {
    const ids = unmatchedIds.filter(id => !(id in waiting));
    await queueForRetry(ids, retryQueue, new Set(ids));
  }
  stats.awaiting_retry = Object.keys(await getRetryQueue()).length;

  // Update scan state — but only when this cycle actually reached the end
  // of the candidate set. If it was capped, advancing the cursor to "now"
  // would incorrectly mark content that hasn't been body-fetched yet as
  // fully scanned.
  if (!stats.capped) {
    const now = Date.now();
    await updateLastScanState(now, now, window_days);
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(1);

  // Log resolution stats summary (non-PII counters)
  const resolutionStats = getResolutionStats();
  if (resolutionStats) {
    resolutionStats.dedup_merged = dedupResult ? dedupResult.merged : 0;
    console.log(SCANNER_LOG_PREFIX, 'RESOLUTION_STATS', JSON.stringify(resolutionStats));
  }

  console.log(SCANNER_LOG_PREFIX, '='.repeat(60));
  console.log(SCANNER_LOG_PREFIX, 'SCAN_COMPLETE', `${duration}s`);
  console.log(SCANNER_LOG_PREFIX, 'STATS', JSON.stringify(stats));
  console.log(SCANNER_LOG_PREFIX, '='.repeat(60));

  return {
    success: true,
    duration_seconds: parseFloat(duration),
    stats,
  };

  } finally {
    // Always clean up resolution stats, even on exception
    endResolutionStats();
  }
}

/**
 * @typedef {Object} ScanResult
 * @property {boolean} success
 * @property {number} duration_seconds
 * @property {Object} stats
 * @property {number} stats.total
 * @property {number} stats.processed
 * @property {number} stats.skipped
 * @property {number} stats.blocked
 * @property {number} stats.orders_created
 * @property {number} stats.orders_cancelled
 * @property {number} stats.errors - emails this scan could not check
 * @property {number} stats.awaiting_retry - emails from any scan that will be tried again
 * @property {boolean} stats.capped - did not get through all candidates
 * @property {number|null} stats.paused_until - epoch ms, set when the backend can't check any email now
 * @property {boolean} stats.daily_limit_reached - the pause is because of the daily AI limit
 */
