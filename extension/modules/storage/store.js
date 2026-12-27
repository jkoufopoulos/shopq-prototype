/**
 * Return Watch Storage Store
 * Wrapper for chrome.storage.local with Order and OrderEmail operations.
 *
 * All operations are atomic using single chrome.storage.local.set calls.
 * Indices are maintained automatically for fast lookups.
 *
 * Note: This file is loaded via importScripts in the service worker.
 * Schema types and helpers are available from schema.js loaded first.
 */

const STORE_LOG_PREFIX = '[ReturnWatch:Store]';

// ============================================================
// STORAGE MUTEX
// ============================================================

/**
 * Promise-chain serializer for mutating storage operations.
 * Prevents read-modify-write races when multiple upserts overlap.
 * Zero overhead in the normal sequential case (promise resolves immediately).
 */
let _storageMutex = Promise.resolve();

/**
 * Module-level resolution stats. Set via setResolutionStats() before a scan,
 * read via getResolutionStats() after. Accumulates counters across upserts.
 * @type {Object|null}
 */
let _resolutionStats = null;

/**
 * Begin tracking resolution stats for a scan cycle.
 * @returns {Object} The stats object (also accessible via getResolutionStats)
 */
function beginResolutionStats() {
  _resolutionStats = {
    identity_order_id: 0,
    identity_tracking: 0,
    fuzzy_match: 0,
    conflict_reject: 0,
    no_match: 0,
    merchant_from_display_name: 0,
  };
  return _resolutionStats;
}

/**
 * Get the current resolution stats (or null if not tracking).
 * @returns {Object|null}
 */
function getResolutionStats() {
  return _resolutionStats;
}

/**
 * Stop tracking resolution stats.
 */
function endResolutionStats() {
  _resolutionStats = null;
}

function withStorageLock(fn) {
  const next = _storageMutex.then(fn, fn);
  _storageMutex = next.catch(() => {});
  return next;
}

// ============================================================
// ENCRYPTION HELPERS (SEC-009)
// ============================================================
// encryptOrder/decryptOrder/encryptOrderEmail/decryptOrderEmail come from
// crypto.js (loaded earlier via importScripts). Decryption is a no-op for
// fields that were never encrypted (pre-SEC-009 records), so these are
// safe to call unconditionally on every read/write path below.

/**
 * Decrypt every Order in a raw (order_key -> Order) map.
 * Used only where matching/merge logic needs plaintext across many
 * entries at once (upsertOrder's entity resolution) — single-entry
 * reads/writes decrypt just the one entry they touch instead.
 */
async function _decryptOrdersMap(rawOrders) {
  const entries = await Promise.all(
    Object.entries(rawOrders).map(async ([key, order]) => [key, await decryptOrder(order)])
  );
  return Object.fromEntries(entries);
}

/** Encrypt every Order in a plaintext (order_key -> Order) map. */
async function _encryptOrdersMap(orders) {
  const entries = await Promise.all(
    Object.entries(orders).map(async ([key, order]) => [key, await encryptOrder(order)])
  );
  return Object.fromEntries(entries);
}

// ============================================================
// INITIALIZATION
// ============================================================

/**
 * Initialize storage with empty defaults if not present.
 * Safe to call multiple times.
 *
 * @returns {Promise<void>}
 */
async function initializeStorage() {
  const defaults = {
    [STORAGE_KEYS.ORDERS_BY_KEY]: {},
    [STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID]: {},
    [STORAGE_KEYS.ORDER_KEY_BY_TRACKING]: {},
    [STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT]: {},
    [STORAGE_KEYS.ORDER_EMAILS_BY_ID]: {},
    [STORAGE_KEYS.PROCESSED_EMAIL_IDS]: {},
    [STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN]: {},
    [STORAGE_KEYS.LAST_SCAN_EPOCH_MS]: 0,
    [STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS]: 0,
    [STORAGE_KEYS.LAST_SCAN_WINDOW_DAYS]: 14,
    [STORAGE_KEYS.TEMPLATE_CACHE]: {},
  };

  const existing = await chrome.storage.local.get(Object.keys(defaults));

  const toSet = {};
  for (const [key, defaultValue] of Object.entries(defaults)) {
    if (existing[key] === undefined) {
      toSet[key] = defaultValue;
    }
  }

  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
    console.log(STORE_LOG_PREFIX, 'Initialized storage with defaults:', Object.keys(toSet));
  }
}

/**
 * Backfill merchant index for orders that existed before the index was added.
 * Idempotent — safe to call on every startup, no-ops if index is already complete.
 *
 * @returns {Promise<{added: number}>}
 */
async function backfillMerchantIndex() {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDERS_BY_KEY,
    STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT,
  ]);

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const merchantIndex = result[STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT] || {};
  let added = 0;

  for (const [key, order] of Object.entries(orders)) {
    const merchant = computeNormalizedMerchant(order);
    if (!merchant) continue;
    if (!merchantIndex[merchant]) merchantIndex[merchant] = [];
    if (!merchantIndex[merchant].includes(key)) {
      merchantIndex[merchant].push(key);
      added++;
    }
  }

  if (added > 0) {
    await chrome.storage.local.set({ [STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT]: merchantIndex });
    console.log(STORE_LOG_PREFIX, 'BACKFILL_MERCHANT_INDEX', added, 'orders indexed');
  }

  return { added };
}

// ============================================================
// ORDER OPERATIONS
// ============================================================

/**
 * Get an Order by its order_key.
 *
 * @param {string} order_key
 * @returns {Promise<Order|null>}
 */
async function getOrder(order_key) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.ORDERS_BY_KEY);
  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const order = orders[order_key];
  return order ? decryptOrder(order) : null;
}

/**
 * Get all Orders.
 *
 * @returns {Promise<Order[]>}
 */
async function getAllOrders() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.ORDERS_BY_KEY);
  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const decrypted = await _decryptOrdersMap(orders);
  return Object.values(decrypted);
}

/**
 * Get Orders filtered by status.
 *
 * @param {OrderStatus} status
 * @returns {Promise<Order[]>}
 */
async function getOrdersByStatus(status) {
  const orders = await getAllOrders();
  return orders.filter(o => o.order_status === status);
}

/**
 * Get Orders with known deadlines (for Return Watch section).
 *
 * @returns {Promise<Order[]>}
 */
async function getOrdersWithDeadlines() {
  const orders = await getAllOrders();
  return orders.filter(o =>
    o.order_status === ORDER_STATUS.ACTIVE &&
    o.deadline_confidence !== DEADLINE_CONFIDENCE.UNKNOWN &&
    o.return_by_date
  );
}

/**
 * Find an Order by order_id (merchant order number).
 *
 * @param {string} order_id
 * @returns {Promise<Order|null>}
 */
async function findOrderByOrderId(order_id) {
  if (!order_id) return null;

  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID,
    STORAGE_KEYS.ORDERS_BY_KEY,
  ]);

  const index = result[STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID] || {};
  const order_key = index[order_id];
  if (!order_key) return null;

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const order = orders[order_key];
  return order ? decryptOrder(order) : null;
}

/**
 * Find an Order by tracking number.
 *
 * @param {string} tracking_number
 * @returns {Promise<Order|null>}
 */
async function findOrderByTracking(tracking_number) {
  if (!tracking_number) return null;

  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDER_KEY_BY_TRACKING,
    STORAGE_KEYS.ORDERS_BY_KEY,
  ]);

  const index = result[STORAGE_KEYS.ORDER_KEY_BY_TRACKING] || {};
  const order_key = index[tracking_number];
  if (!order_key) return null;

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const order = orders[order_key];
  return order ? decryptOrder(order) : null;
}

// resolveMatchingOrder() is provided by resolution.js (loaded earlier via importScripts)

/** What the backend calls an order if the email doesn't say what was bought. */
const UNNAMED_ITEM = 'Purchase';

/** The earlier of two ISO dates, either of which can be missing. */
function earlierDate(a, b) {
  return a && b ? (a < b ? a : b) : a || b;
}

/**
 * Complete an order with the delivery date, return window and deadline of
 * another record of the same order.
 *
 * Each email knows only a part: the confirmation has the policy and an estimate
 * of the delivery date, which the delivery email replaces. Where two emails
 * disagree, the earlier deadline counts: too early beats too late, and the
 * result doesn't depend on which of them is processed first. Only a deadline
 * that the user entered is never replaced.
 *
 * @param {Order} order - Updated in place
 * @param {Order} other
 */
async function combineDeliveryAndDeadline(order, other) {
  const both = [order, other];
  const isExact = (o) => o.return_by_date && o.deadline_confidence === DEADLINE_CONFIDENCE.EXACT;
  const entered = both.find((o) => o.return_by_date && o.return_by_date_entered);
  const exact = both.filter(isExact);
  const facts = (o) => [o.delivery_date, o.estimated_delivery_date, o.return_window_days].join();
  const isNew = facts(order) !== facts(other);

  // What to fall back on: the record that knows most about the delivery.
  const known = (o) => (o.delivery_date ? 2 : o.estimated_delivery_date ? 1 : 0);
  const candidates = both.filter((o) => o.return_by_date);
  const best = candidates.filter((o) => known(o) === Math.max(...candidates.map(known)));

  order.delivery_date = earlierDate(order.delivery_date, other.delivery_date);
  order.estimated_delivery_date = earlierDate(order.estimated_delivery_date, other.estimated_delivery_date);
  order.return_window_days = Math.min(...both.map((o) => o.return_window_days || Infinity));
  if (order.return_window_days === Infinity) order.return_window_days = undefined;

  if (entered || exact.length > 0) {
    order.return_by_date = entered ? entered.return_by_date
      : exact.map((o) => o.return_by_date).reduce(earlierDate);
    order.return_by_date_entered = Boolean(entered) || undefined;
    order.deadline_confidence = DEADLINE_CONFIDENCE.EXACT;
    return;
  }

  if (best.length > 0) {
    order.deadline_confidence = best[0].deadline_confidence;
    order.return_by_date = best.map((o) => o.return_by_date).reduce(earlierDate);
  }
  if (!isNew) return;

  // Unknown for a store without a rule, if no email names a window. The backend
  // has already used its default for those, so keep that.
  const recomputed = await computeReturnByDate(order);
  if (!recomputed.return_by_date) return;
  order.return_by_date = recomputed.return_by_date;
  order.deadline_confidence = recomputed.deadline_confidence;
  console.log(STORE_LOG_PREFIX, 'DEADLINE_REANCHORED', order.order_key,
    'new anchor:', order.delivery_date || order.estimated_delivery_date,
    'new deadline:', order.return_by_date);
}

/**
 * Upsert (create or update) an Order.
 * Automatically maintains indices and updates timestamps.
 * For new orders (key not yet in storage), runs entity resolution
 * to find and merge with an existing matching order.
 *
 * @param {Order} order
 * @returns {Promise<Order>}
 */
async function upsertOrder(order) {
  return withStorageLock(async () => {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDERS_BY_KEY,
    STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID,
    STORAGE_KEYS.ORDER_KEY_BY_TRACKING,
    STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT,
    STORAGE_KEYS.CANCELLED_ORDER_IDS,
  ]);

  // Decrypted in full: entity resolution below compares plaintext
  // order_id/tracking_number across every same-merchant candidate, not
  // just the single entry this call ends up writing.
  const orders = await _decryptOrdersMap(result[STORAGE_KEYS.ORDERS_BY_KEY] || {});
  const orderIdIndex = result[STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID] || {};
  const trackingIndex = result[STORAGE_KEYS.ORDER_KEY_BY_TRACKING] || {};
  const merchantIndex = result[STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT] || {};

  // Before the matching below, which keeps cancelled orders apart from new ones
  const cancelledIds = result[STORAGE_KEYS.CANCELLED_ORDER_IDS] || [];
  if (order.order_status === ORDER_STATUS.ACTIVE && cancelledIds.includes(order.order_id)) {
    order.order_status = ORDER_STATUS.CANCELLED;
  }

  // Entity resolution: if this order_key doesn't exist in storage,
  // check if it matches an existing order under a different key
  if (!orders[order.order_key]) {
    const matchedKey = resolveMatchingOrder(order, orders, orderIdIndex, trackingIndex, merchantIndex, _resolutionStats);
    if (matchedKey) {
      // Re-key the incoming order to merge with the existing one
      order.order_key = matchedKey;
    }
  }

  // Merge with existing order if present
  const existing = orders[order.order_key];
  if (existing) {
    // Preserve terminal statuses during pipeline re-processing.
    // This prevents the scanner from resetting user-marked statuses.
    // For intentional status changes, use updateOrderStatus() which bypasses this.
    if (existing.order_status === 'returned' || existing.order_status === 'dismissed' || existing.order_status === 'cancelled') {
      order.order_status = existing.order_status;
    }

    // Merge source_email_ids (union)
    const emailIds = new Set([...(existing.source_email_ids || []), ...(order.source_email_ids || [])]);
    order.source_email_ids = Array.from(emailIds);

    // Keep earlier purchase_date
    if (existing.purchase_date && (!order.purchase_date || existing.purchase_date < order.purchase_date)) {
      order.purchase_date = existing.purchase_date;
    }

    // Keep existing created_at and match_time (never rewrite history)
    order.created_at = existing.created_at;
    order.match_time = existing.match_time || existing.purchase_date || existing.created_at;

    // Prefer non-empty values from either source
    order.order_id = order.order_id || (hasOrderNumber(existing) ? existing.order_id : undefined);
    order.tracking_number = order.tracking_number || existing.tracking_number;
    order.return_portal_link = order.return_portal_link || existing.return_portal_link;
    order.evidence_quote = order.evidence_quote || existing.evidence_quote;
    order.amount = order.amount || existing.amount;

    // The email of this order that names the products isn't always the last one.
    if (!order.item_summary || (order.item_summary === UNNAMED_ITEM && existing.item_summary)) {
      order.item_summary = existing.item_summary;
    }

    await combineDeliveryAndDeadline(order, existing);
  }

  // Update timestamp
  order.updated_at = new Date().toISOString();

  // Store the order
  orders[order.order_key] = order;

  // Update indices
  if (order.order_id) {
    orderIdIndex[order.order_id] = order.order_key;
  }
  if (order.tracking_number) {
    trackingIndex[order.tracking_number] = order.order_key;
  }

  // Maintain merchant index
  const merchant = computeNormalizedMerchant(order);
  if (merchant) {
    if (!merchantIndex[merchant]) {
      merchantIndex[merchant] = [];
    }
    if (!merchantIndex[merchant].includes(order.order_key)) {
      merchantIndex[merchant].push(order.order_key);
    }
  }

  // Atomic write (re-encrypt the whole map — every entry above was decrypted on read)
  await chrome.storage.local.set({
    [STORAGE_KEYS.ORDERS_BY_KEY]: await _encryptOrdersMap(orders),
    [STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID]: orderIdIndex,
    [STORAGE_KEYS.ORDER_KEY_BY_TRACKING]: trackingIndex,
    [STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT]: merchantIndex,
  });

  console.log(STORE_LOG_PREFIX, 'Upserted order:', order.order_key, order.merchant_display_name);
  return order;
  }); // end withStorageLock
}

/**
 * Link an email to an existing Order.
 * Adds email_id to source_email_ids if not already present.
 *
 * @param {string} email_id
 * @param {string} order_key
 * @returns {Promise<Order|null>}
 */
async function linkEmailToOrder(email_id, order_key) {
  const order = await getOrder(order_key);
  if (!order) return null;

  if (!order.source_email_ids.includes(email_id)) {
    order.source_email_ids.push(email_id);
    await upsertOrder(order);
    console.log(STORE_LOG_PREFIX, 'Linked email', email_id, 'to order', order_key);
  }

  return order;
}

/**
 * Update Order status.
 * Directly updates storage to bypass upsertOrder's terminal status preservation.
 *
 * @param {string} order_key
 * @param {OrderStatus} status
 * @returns {Promise<Order|null>}
 */
async function updateOrderStatus(order_key, status) {
  return withStorageLock(async () => {
  const result = await chrome.storage.local.get(STORAGE_KEYS.ORDERS_BY_KEY);
  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};

  const rawOrder = orders[order_key];
  if (!rawOrder) return null;
  const order = await decryptOrder(rawOrder);

  // Update status and timestamp
  order.order_status = status;
  order.updated_at = new Date().toISOString();

  // Save directly to bypass upsertOrder's terminal status preservation
  orders[order_key] = await encryptOrder(order);
  await chrome.storage.local.set({ [STORAGE_KEYS.ORDERS_BY_KEY]: orders });

  console.log(STORE_LOG_PREFIX, 'Updated order status:', order_key, '->', status);
  return order;
  }); // end withStorageLock
}

/**
 * Cancel an order by its merchant order number (order_id).
 * Looks up the order via the order_id index and marks it as CANCELLED. If it is
 * not stored yet, upsertOrder() does that later: the email of an order can be
 * read after the one that cancels it.
 *
 * @param {string} order_id - Merchant order number (e.g., Amazon order number)
 * @returns {Promise<Order|null>} The cancelled order, or null if not found
 */
async function cancelOrderByOrderId(order_id) {
  if (!order_id) return null;

  const order = await findOrderByOrderId(order_id);
  if (!order) {
    console.log(STORE_LOG_PREFIX, 'Cancel: no order yet for order_id:', order_id);
    await withStorageLock(async () => {
      const key = STORAGE_KEYS.CANCELLED_ORDER_IDS;
      const cancelledIds = (await chrome.storage.local.get(key))[key] || [];
      await chrome.storage.local.set({ [key]: [...new Set([...cancelledIds, order_id])] });
    });
    return null;
  }

  if (order.order_status === ORDER_STATUS.CANCELLED) {
    console.log(STORE_LOG_PREFIX, 'Cancel: already cancelled:', order_id);
    return order;
  }

  order.order_status = ORDER_STATUS.CANCELLED;
  await upsertOrder(order);
  console.log(STORE_LOG_PREFIX, 'Cancelled order:', order_id, 'key:', order.order_key);
  return order;
}

/**
 * Merge two Orders into one (for escalation).
 * Merges source Order into target Order, deletes source.
 *
 * @param {string} target_order_key - Order to keep
 * @param {string} source_order_key - Order to merge and delete
 * @returns {Promise<Order|null>}
 */
async function mergeOrders(target_order_key, source_order_key) {
  return withStorageLock(async () => {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDERS_BY_KEY,
    STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID,
    STORAGE_KEYS.ORDER_KEY_BY_TRACKING,
    STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT,
  ]);

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const orderIdIndex = result[STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID] || {};
  const trackingIndex = result[STORAGE_KEYS.ORDER_KEY_BY_TRACKING] || {};
  const merchantIndex = result[STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT] || {};

  const rawTarget = orders[target_order_key];
  const rawSource = orders[source_order_key];

  if (!rawTarget || !rawSource) {
    console.warn(STORE_LOG_PREFIX, 'Merge failed: missing order(s)');
    return null;
  }

  const target = await decryptOrder(rawTarget);
  const source = await decryptOrder(rawSource);

  // Propagate terminal status: if source has a terminal status and target doesn't,
  // the merged result inherits it (cancellation/returned signals are sticky)
  const TERMINAL_STATUSES = ['cancelled', 'returned', 'dismissed'];
  if (TERMINAL_STATUSES.includes(source.order_status) && !TERMINAL_STATUSES.includes(target.order_status)) {
    target.order_status = source.order_status;
  }

  // Merge source_email_ids
  for (const email_id of source.source_email_ids) {
    if (!target.source_email_ids.includes(email_id)) {
      target.source_email_ids.push(email_id);
    }
  }

  // Merge dates (prefer earlier purchase_date)
  if (source.purchase_date && (!target.purchase_date || source.purchase_date < target.purchase_date)) {
    target.purchase_date = source.purchase_date;
  }
  if (source.ship_date && !target.ship_date) {
    target.ship_date = source.ship_date;
  }
  await combineDeliveryAndDeadline(target, source);

  // Merge tracking_number if target doesn't have one
  if (source.tracking_number && !target.tracking_number) {
    target.tracking_number = source.tracking_number;
    trackingIndex[source.tracking_number] = target_order_key;
  }

  // Update timestamp
  target.updated_at = new Date().toISOString();

  // Delete source order, store re-encrypted target
  delete orders[source_order_key];
  orders[target_order_key] = await encryptOrder(target);

  // Update indices: redirect source's order_id/tracking to target
  if (source.order_id && orderIdIndex[source.order_id] === source_order_key) {
    orderIdIndex[source.order_id] = target_order_key;
  }
  if (source.tracking_number && trackingIndex[source.tracking_number] === source_order_key) {
    trackingIndex[source.tracking_number] = target_order_key;
  }

  // Remove source from merchant index
  const sourceMerchant = computeNormalizedMerchant(source);
  if (sourceMerchant && merchantIndex[sourceMerchant]) {
    merchantIndex[sourceMerchant] = merchantIndex[sourceMerchant].filter(k => k !== source_order_key);
    if (merchantIndex[sourceMerchant].length === 0) {
      delete merchantIndex[sourceMerchant];
    }
  }

  // Ensure target is in merchant index
  const targetMerchant = computeNormalizedMerchant(target);
  if (targetMerchant) {
    if (!merchantIndex[targetMerchant]) {
      merchantIndex[targetMerchant] = [];
    }
    if (!merchantIndex[targetMerchant].includes(target_order_key)) {
      merchantIndex[targetMerchant].push(target_order_key);
    }
  }

  // Atomic write
  await chrome.storage.local.set({
    [STORAGE_KEYS.ORDERS_BY_KEY]: orders,
    [STORAGE_KEYS.ORDER_KEY_BY_ORDER_ID]: orderIdIndex,
    [STORAGE_KEYS.ORDER_KEY_BY_TRACKING]: trackingIndex,
    [STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT]: merchantIndex,
  });

  console.log(STORE_LOG_PREFIX, 'Merged order', source_order_key, 'into', target_order_key);
  return target;
  }); // end withStorageLock
}

// ============================================================
// ORDER EMAIL OPERATIONS
// ============================================================

/**
 * Get an OrderEmail by email_id.
 *
 * @param {string} email_id
 * @returns {Promise<OrderEmail|null>}
 */
async function getOrderEmail(email_id) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.ORDER_EMAILS_BY_ID);
  const emails = result[STORAGE_KEYS.ORDER_EMAILS_BY_ID] || {};
  const email = emails[email_id];
  return email ? decryptOrderEmail(email) : null;
}

/**
 * Store an OrderEmail record.
 *
 * @param {OrderEmail} orderEmail
 * @returns {Promise<OrderEmail>}
 */
async function storeOrderEmail(orderEmail) {
  return withStorageLock(async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.ORDER_EMAILS_BY_ID);
    const emails = result[STORAGE_KEYS.ORDER_EMAILS_BY_ID] || {};

    emails[orderEmail.email_id] = await encryptOrderEmail(orderEmail);

    await chrome.storage.local.set({
      [STORAGE_KEYS.ORDER_EMAILS_BY_ID]: emails,
    });

    return orderEmail;
  });
}

/**
 * Update an OrderEmail with extracted data.
 *
 * @param {string} email_id
 * @param {ExtractedData} extracted
 * @returns {Promise<OrderEmail|null>}
 */
async function updateOrderEmailExtracted(email_id, extracted) {
  const orderEmail = await getOrderEmail(email_id);
  if (!orderEmail) return null;

  orderEmail.extracted = extracted;
  orderEmail.processed = true;

  return storeOrderEmail(orderEmail);
}

// ============================================================
// PROCESSED EMAIL TRACKING
// ============================================================

/**
 * Read processed email IDs as an object map.
 * Handles backward compat: migrates legacy array format to object on read.
 *
 * @returns {Promise<Object>} Map of email_id -> true
 */
async function _getProcessedMap() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.PROCESSED_EMAIL_IDS);
  const raw = result[STORAGE_KEYS.PROCESSED_EMAIL_IDS];
  if (!raw) return {};
  // Backward compat: migrate array to object
  if (Array.isArray(raw)) {
    const obj = {};
    for (const id of raw) obj[id] = 1;
    return obj;
  }
  return raw;
}

/**
 * Check if an email has already been processed. O(1) lookup.
 *
 * @param {string} email_id
 * @returns {Promise<boolean>}
 */
async function isEmailProcessed(email_id) {
  const processed = await _getProcessedMap();
  return email_id in processed;
}

/**
 * Mark an email as processed. It no longer needs an answer, so this also takes
 * it out of the retry queue.
 *
 * @param {string} email_id
 * @returns {Promise<void>}
 */
async function markEmailProcessed(email_id) {
  return withStorageLock(async () => {
    const processed = await _getProcessedMap();
    const queue = await getRetryQueue();
    const changes = {};
    if (!(email_id in processed)) {
      processed[email_id] = 1;
      changes[STORAGE_KEYS.PROCESSED_EMAIL_IDS] = processed;
    }
    if (email_id in queue) {
      delete queue[email_id];
      changes[STORAGE_KEYS.RETRY_QUEUE] = queue;
    }
    if (Object.keys(changes).length > 0) {
      await chrome.storage.local.set(changes);
    }
  });
}

// ============================================================
// RETRY QUEUE
// ============================================================

/**
 * Emails a scan found but could not check yet.
 *
 * @returns {Promise<Object<string, RetryEntry>>} Map of email_id -> entry
 */
async function getRetryQueue() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.RETRY_QUEUE);
  return result[STORAGE_KEYS.RETRY_QUEUE] || {};
}

/**
 * Add emails to the retry queue, or replace their existing entries.
 *
 * @param {Object<string, RetryEntry>} entries
 * @returns {Promise<void>}
 */
async function addToRetryQueue(entries) {
  return withStorageLock(async () => {
    const queue = await getRetryQueue();
    await chrome.storage.local.set({
      [STORAGE_KEYS.RETRY_QUEUE]: { ...queue, ...entries },
    });
  });
}

/**
 * Until when automatic scans should wait because the backend can't check any
 * email right now.
 *
 * @returns {Promise<number>} Epoch ms, 0 if scans were never paused
 */
async function getScanPausedUntil() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SCAN_PAUSED_UNTIL_MS);
  return result[STORAGE_KEYS.SCAN_PAUSED_UNTIL_MS] || 0;
}

/**
 * @param {number} epoch_ms
 * @returns {Promise<void>}
 */
async function setScanPausedUntil(epoch_ms) {
  await chrome.storage.local.set({ [STORAGE_KEYS.SCAN_PAUSED_UNTIL_MS]: epoch_ms });
}

/**
 * Get the last reminder sent for each order that is due soon.
 *
 * @returns {Promise<Object<string, string>>} order_key -> reminder (see reminders.js)
 */
async function getSentReminders() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SENT_REMINDERS);
  return result[STORAGE_KEYS.SENT_REMINDERS] || {};
}

/**
 * @param {Object<string, string>} reminders - order_key -> reminder
 * @returns {Promise<void>}
 */
async function setSentReminders(reminders) {
  await chrome.storage.local.set({ [STORAGE_KEYS.SENT_REMINDERS]: reminders });
}

// ============================================================
// SCAN STATE
// ============================================================

/**
 * Get last scan state.
 *
 * @returns {Promise<{epoch_ms: number, internal_date_ms: number, window_days: number}>}
 */
async function getLastScanState() {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.LAST_SCAN_EPOCH_MS,
    STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS,
    STORAGE_KEYS.LAST_SCAN_WINDOW_DAYS,
  ]);

  return {
    epoch_ms: result[STORAGE_KEYS.LAST_SCAN_EPOCH_MS] || 0,
    internal_date_ms: result[STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS] || 0,
    window_days: result[STORAGE_KEYS.LAST_SCAN_WINDOW_DAYS] || 14,
  };
}

/**
 * Update last scan state.
 *
 * @param {number} epoch_ms - Current time in ms
 * @param {number} internal_date_ms - Latest email internalDate
 * @param {number} [window_days=14] - Scan window in days
 * @returns {Promise<void>}
 */
async function updateLastScanState(epoch_ms, internal_date_ms, window_days = 14) {
  await chrome.storage.local.set({
    [STORAGE_KEYS.LAST_SCAN_EPOCH_MS]: epoch_ms,
    [STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS]: internal_date_ms,
    [STORAGE_KEYS.LAST_SCAN_WINDOW_DAYS]: window_days,
  });
}

/**
 * Has the initial full-history backfill reached the end of its window
 * without being capped? Defaults to false for every user (including
 * existing installs) since prior scans never tracked this.
 *
 * @returns {Promise<boolean>}
 */
async function getBackfillComplete() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.BACKFILL_COMPLETE);
  return result[STORAGE_KEYS.BACKFILL_COMPLETE] === true;
}

/**
 * Record whether the initial full-history backfill is complete.
 *
 * @param {boolean} value
 * @returns {Promise<void>}
 */
async function setBackfillComplete(value) {
  await chrome.storage.local.set({
    [STORAGE_KEYS.BACKFILL_COMPLETE]: value === true,
  });
}

// ============================================================
// TEMPLATE CACHE
// ============================================================

/**
 * Get cached LLM extraction by template hash.
 *
 * @param {string} template_hash
 * @returns {Promise<LLMExtraction|null>}
 */
async function getTemplateCache(template_hash) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.TEMPLATE_CACHE);
  const cache = result[STORAGE_KEYS.TEMPLATE_CACHE] || {};
  return cache[template_hash] || null;
}

/**
 * Store LLM extraction in template cache.
 *
 * @param {string} template_hash
 * @param {LLMExtraction} extraction
 * @returns {Promise<void>}
 */
async function setTemplateCache(template_hash, extraction) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.TEMPLATE_CACHE);
  const cache = result[STORAGE_KEYS.TEMPLATE_CACHE] || {};

  cache[template_hash] = extraction;

  await chrome.storage.local.set({
    [STORAGE_KEYS.TEMPLATE_CACHE]: cache,
  });
}

// ============================================================
// MERCHANT RULES
// ============================================================

/**
 * Get merchant return window rule.
 *
 * @param {string} merchant_domain
 * @returns {Promise<number|null>} Return window days or null
 */
async function getMerchantRule(merchant_domain) {
  if (!merchant_domain) return null;

  const result = await chrome.storage.local.get(STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN);
  const rules = result[STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN] || {};
  return rules[merchant_domain] || null;
}

/**
 * Set merchant return window rule.
 *
 * @param {string} merchant_domain
 * @param {number} window_days - Return window in days (30, 60, 90, or custom)
 * @returns {Promise<void>}
 */
async function setMerchantRule(merchant_domain, window_days) {
  if (!merchant_domain || !window_days) return;

  const result = await chrome.storage.local.get(STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN);
  const rules = result[STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN] || {};

  rules[merchant_domain] = window_days;

  await chrome.storage.local.set({
    [STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN]: rules,
  });

  console.log(STORE_LOG_PREFIX, 'Set merchant rule:', merchant_domain, '=', window_days, 'days');
}

/**
 * Get all merchant rules.
 *
 * @returns {Promise<Object<string, number>>} Map of merchant_domain -> window_days
 */
async function getAllMerchantRules() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN);
  return result[STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN] || {};
}

/**
 * Delete a merchant rule.
 *
 * @param {string} merchant_domain
 * @returns {Promise<void>}
 */
async function deleteMerchantRule(merchant_domain) {
  if (!merchant_domain) return;

  const result = await chrome.storage.local.get(STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN);
  const rules = result[STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN] || {};

  delete rules[merchant_domain];

  await chrome.storage.local.set({
    [STORAGE_KEYS.MERCHANT_RULES_BY_DOMAIN]: rules,
  });

  console.log(STORE_LOG_PREFIX, 'Deleted merchant rule:', merchant_domain);
}

// ============================================================
// UTILITIES
// ============================================================

/**
 * Clear all storage (for testing/reset).
 *
 * @returns {Promise<void>}
 */
async function clearAllStorage() {
  await chrome.storage.local.clear();
  console.log(STORE_LOG_PREFIX, 'Cleared all storage');
  await initializeStorage();
}

/**
 * Soft reset: clear scan state so emails get re-evaluated, but preserve existing orders.
 * Called on extension update so cards persist across reloads while allowing
 * updated pipeline code to re-process emails.
 *
 * Clears: processed email IDs, scan timestamps, scan pause, template cache, and
 *   the backfill flag, so that scans use the full window until one completes
 * Preserves: orders, indices, merchant rules, retry queue (the next scan may
 *   use a window too small to find those emails again)
 *
 * @returns {Promise<void>}
 */
async function resetScanState() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.PROCESSED_EMAIL_IDS]: {},
    [STORAGE_KEYS.LAST_SCAN_EPOCH_MS]: 0,
    [STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS]: 0,
    [STORAGE_KEYS.SCAN_PAUSED_UNTIL_MS]: 0,
    [STORAGE_KEYS.TEMPLATE_CACHE]: {},
    [STORAGE_KEYS.BACKFILL_COMPLETE]: false,
  });
  console.log(STORE_LOG_PREFIX, 'Reset scan state (preserved orders and merchant rules)');
}

/**
 * Backfill estimated_delivery_date for existing orders.
 *
 * For orders that have delivery_date but no delivery confirmation email,
 * the delivery_date was likely an estimated date. This moves it to
 * estimated_delivery_date so the anchor date logic works correctly.
 *
 * @returns {Promise<{updated: number, skipped: number}>}
 */
async function backfillEstimatedDeliveryDates() {
  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDERS_BY_KEY,
    STORAGE_KEYS.ORDER_EMAILS_BY_ID,
  ]);

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const orderEmails = result[STORAGE_KEYS.ORDER_EMAILS_BY_ID] || {};

  let updated = 0;
  let skipped = 0;

  for (const [order_key, order] of Object.entries(orders)) {
    // Skip if no delivery_date to migrate
    if (!order.delivery_date) {
      skipped++;
      continue;
    }

    // Skip if already has estimated_delivery_date (already migrated)
    if (order.estimated_delivery_date) {
      skipped++;
      continue;
    }

    // Check if any source email is a DELIVERY type
    const hasDeliveryEmail = (order.source_email_ids || []).some(emailId => {
      const emailRecord = orderEmails[emailId];
      return emailRecord && emailRecord.email_type === 'delivery';
    });

    if (hasDeliveryEmail) {
      // This order has an actual delivery email, so delivery_date is correct
      console.log(STORE_LOG_PREFIX, 'BACKFILL_SKIP', order_key, 'has delivery email');
      skipped++;
      continue;
    }

    // No delivery email - the delivery_date was probably estimated
    // Move it to estimated_delivery_date
    console.log(STORE_LOG_PREFIX, 'BACKFILL_MIGRATE', order_key,
      'moving delivery_date to estimated_delivery_date:', order.delivery_date);

    order.estimated_delivery_date = order.delivery_date;
    order.delivery_date = null;
    order.updated_at = new Date().toISOString();
    updated++;
  }

  // Save updated orders
  if (updated > 0) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.ORDERS_BY_KEY]: orders,
    });
  }

  console.log(STORE_LOG_PREFIX, 'BACKFILL_COMPLETE', `updated: ${updated}, skipped: ${skipped}`);
  return { updated, skipped };
}

/**
 * Get storage stats for diagnostics.
 *
 * @returns {Promise<Object>}
 */
async function getStorageStats() {
  const result = await chrome.storage.local.get(null);

  const orders = Object.values(result[STORAGE_KEYS.ORDERS_BY_KEY] || {});
  const emails = Object.keys(result[STORAGE_KEYS.ORDER_EMAILS_BY_ID] || {});
  const processed = result[STORAGE_KEYS.PROCESSED_EMAIL_IDS] || {};
  const processedCount = Array.isArray(processed) ? processed.length : Object.keys(processed).length;

  return {
    order_count: orders.length,
    active_orders: orders.filter(o => o.order_status === ORDER_STATUS.ACTIVE).length,
    deadline_known: orders.filter(o => o.deadline_confidence !== DEADLINE_CONFIDENCE.UNKNOWN).length,
    email_count: emails.length,
    processed_count: processedCount,
    last_scan: new Date(result[STORAGE_KEYS.LAST_SCAN_EPOCH_MS] || 0).toISOString(),
  };
}

/**
 * Find existing order by order_id or tracking_number.
 * Used for safe prelink (P2).
 *
 * @param {string} [order_id]
 * @param {string} [tracking_number]
 * @returns {Promise<Order|null>}
 */
async function findExistingOrder(order_id, tracking_number) {
  // Priority: order_id first, then tracking_number
  if (order_id) {
    const order = await findOrderByOrderId(order_id);
    if (order) return order;
  }

  if (tracking_number) {
    const order = await findOrderByTracking(tracking_number);
    if (order) return order;
  }

  return null;
}

// ============================================================
// ENTITY RESOLUTION HELPERS
// Pure matching functions (getEffectiveMatchTime, normalizeItemTokens,
// jaccardSimilarity, orderRichness, resolveMatchingOrder) are in
// resolution.js, loaded earlier via importScripts.
// ============================================================

/**
 * Compute a normalized merchant identity for an order.
 * Uses the normalized_merchant field if present (set at scan time),
 * otherwise derives from merchant_domain + merchant_display_name.
 *
 * @param {Order} order
 * @returns {string} Canonical merchant key for indexing/matching
 */
function computeNormalizedMerchant(order) {
  // Prefer pre-computed value (set by scanner in Commit 2)
  if (order.normalized_merchant) {
    return order.normalized_merchant;
  }

  // Derive from domain, applying same normalization as scanner
  let domain = (order.merchant_domain || '').toLowerCase().trim();
  domain = domain.replace(/^(www\.|shop\.|store\.|mail\.|email\.|orders?\.)/, '');

  const domainAliases = {
    'iliabeauty.com': 'ilia.com',
    'shopifyemail.com': null,
    'optiturn.com': null,    // Gap Inc transactional emails
    'postmarkapp.com': null,
    'sendgrid.net': null,
    'mailchimp.com': null,
    'klaviyo.com': null,
  };

  if (domainAliases[domain] !== undefined) {
    domain = domainAliases[domain];
  }

  // If domain resolved to null (email service) or empty, use display name
  if (!domain) {
    if (_resolutionStats) _resolutionStats.merchant_from_display_name = (_resolutionStats.merchant_from_display_name || 0) + 1;
    const name = (order.merchant_display_name || 'unknown').toLowerCase().trim()
      .replace(/\.(com|net|org|co\.uk)$/i, '')
      .replace(/\s*(beauty|store|shop|official|us|inc|llc|co|ltd|limited)\s*$/i, '')
      .replace(/[^a-z0-9]/g, '');
    return name || 'unknown';
  }

  return domain;
}

/**
 * Deduplicate stored orders for a set of merchants.
 * Runs pairwise matching within each merchant group and merges duplicates.
 * Only processes merchants in the input set (bounded scope).
 *
 * @param {Set<string>} merchantKeys - Normalized merchant keys to check
 * @returns {Promise<{merged: number}>}
 */
async function deduplicateStoredOrders(merchantKeys) {
  if (!merchantKeys || merchantKeys.size === 0) return { merged: 0 };

  const FUZZY_TIME_WINDOW_DAYS = 14;
  const MIN_TOKENS_FOR_FUZZY = 2;
  const JACCARD_THRESHOLD_HIGH = 0.60;
  const JACCARD_THRESHOLD_LOW = 0.75;
  const LOW_TOKEN_CEILING = 3;

  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDERS_BY_KEY,
    STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT,
  ]);

  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};
  const merchantIndex = result[STORAGE_KEYS.ORDER_KEYS_BY_MERCHANT] || {};

  let totalMerged = 0;

  for (const merchant of merchantKeys) {
    const candidateKeys = merchantIndex[merchant];
    if (!candidateKeys || candidateKeys.length <= 1) continue;

    // Load candidate orders
    const candidates = [];
    for (const key of candidateKeys) {
      if (orders[key]) {
        candidates.push({ key, order: orders[key] });
      }
    }
    if (candidates.length <= 1) continue;

    // Build clusters using union-find
    const parent = candidates.map((_, i) => i);
    const ufFind = (idx) => {
      while (parent[idx] !== idx) {
        parent[idx] = parent[parent[idx]];
        idx = parent[idx];
      }
      return idx;
    };
    const ufUnion = (i, j) => {
      const ri = ufFind(i);
      const rj = ufFind(j);
      if (ri !== rj) parent[ri] = rj;
    };

    // Pairwise matching
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const a = candidates[i].order;
        const b = candidates[j].order;

        // Order ID conflict guard
        const idA = (a.order_id || '').trim().toUpperCase();
        const idB = (b.order_id || '').trim().toUpperCase();
        if (idA && idB && idA !== idB) continue;

        // Same order_id → merge (checked before the tracking guard so a
        // split shipment of ONE order — same order_id, different tracking —
        // still merges correctly).
        if (idA && idB && idA === idB) {
          ufUnion(i, j);
          continue;
        }

        // The same item ordered again after a cancellation is a new order.
        if (a.order_status !== b.order_status
          && [a, b].some(order => order.order_status === ORDER_STATUS.CANCELLED)) continue;

        // Tracking-number conflict guard: distinct tracking numbers (with no
        // shared order_id to vouch for them) = different orders → never merge
        // on item-text similarity alone.
        const trkA = (a.tracking_number || '').trim().toUpperCase();
        const trkB = (b.tracking_number || '').trim().toUpperCase();
        if (trkA && trkB && trkA !== trkB) continue;

        // Time window check (using stable match_time, not scan wall-clock)
        const timeA = getEffectiveMatchTime(a);
        const timeB = getEffectiveMatchTime(b);
        if (timeA && timeB) {
          const daysDiff = Math.abs(timeA - timeB) / (1000 * 60 * 60 * 24);
          if (daysDiff > FUZZY_TIME_WINDOW_DAYS) continue;
        }

        // Jaccard similarity on item tokens — require minimum tokens on both sides
        const tokensA = normalizeItemTokens(a.item_summary);
        const tokensB = normalizeItemTokens(b.item_summary);

        if (tokensA.size < MIN_TOKENS_FOR_FUZZY || tokensB.size < MIN_TOKENS_FOR_FUZZY) continue;

        const score = jaccardSimilarity(tokensA, tokensB);
        const minTokens = Math.min(tokensA.size, tokensB.size);
        const threshold = minTokens <= LOW_TOKEN_CEILING ? JACCARD_THRESHOLD_LOW : JACCARD_THRESHOLD_HIGH;
        if (score >= threshold) {
          ufUnion(i, j);
        }
      }
    }

    // Group by cluster root
    const clusters = new Map();
    for (let i = 0; i < candidates.length; i++) {
      const root = ufFind(i);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(candidates[i]);
    }

    // Merge each cluster with >1 member.
    // Guard against transitive merges: verify each member directly matches
    // the winner (not just transitively via another member).
    for (const cluster of clusters.values()) {
      if (cluster.length <= 1) continue;

      // Pick richest order as winner
      cluster.sort((a, b) => orderRichness(b.order) - orderRichness(a.order));
      const winner = cluster[0];
      const winnerTokens = normalizeItemTokens(winner.order.item_summary);
      const winnerTime = getEffectiveMatchTime(winner.order);

      for (let k = 1; k < cluster.length; k++) {
        const loser = cluster[k];

        // Direct match verification against winner to prevent transitive chains
        const loserId = (loser.order.order_id || '').trim().toUpperCase();
        const winnerId = (winner.order.order_id || '').trim().toUpperCase();

        // If both have order_ids, they must match
        if (loserId && winnerId && loserId !== winnerId) continue;

        // Same order_id = safe to merge (skip fuzzy check)
        if (!(loserId && winnerId && loserId === winnerId)) {
          // A cancelled order and a new one (same as the pairwise stage).
          if (loser.order.order_status !== winner.order.order_status
            && [loser, winner].some(({ order }) => order.order_status === ORDER_STATUS.CANCELLED)) continue;

          // Tracking-number conflict guard (same as the pairwise stage): with
          // no shared order_id, distinct tracking numbers mean distinct orders.
          const loserTrk = (loser.order.tracking_number || '').trim().toUpperCase();
          const winnerTrk = (winner.order.tracking_number || '').trim().toUpperCase();
          if (loserTrk && winnerTrk && loserTrk !== winnerTrk) continue;

          // Verify time window
          const loserTime = getEffectiveMatchTime(loser.order);
          const daysDiff = Math.abs(winnerTime - loserTime) / (1000 * 60 * 60 * 24);
          if (daysDiff > FUZZY_TIME_WINDOW_DAYS) continue;

          // Verify Jaccard similarity directly with winner
          const loserTokens = normalizeItemTokens(loser.order.item_summary);
          if (winnerTokens.size < MIN_TOKENS_FOR_FUZZY || loserTokens.size < MIN_TOKENS_FOR_FUZZY) continue;
          const score = jaccardSimilarity(winnerTokens, loserTokens);
          const minTokens = Math.min(winnerTokens.size, loserTokens.size);
          const threshold = minTokens <= LOW_TOKEN_CEILING ? JACCARD_THRESHOLD_LOW : JACCARD_THRESHOLD_HIGH;
          if (score < threshold) {
            console.log(STORE_LOG_PREFIX, 'DEDUP_TRANSITIVE_REJECT',
              'merchant:', merchant, 'winner:', winner.key, 'loser:', loser.key,
              'score:', score.toFixed(2), '<', threshold);
            continue;
          }
        }

        console.log(STORE_LOG_PREFIX, 'DEDUP_MERGED',
          'merchant:', merchant, 'winner:', winner.key, 'loser:', loser.key);
        await mergeOrders(winner.key, loser.key);
        totalMerged++;
      }
    }
  }

  if (totalMerged > 0) {
    console.log(STORE_LOG_PREFIX, 'DEDUP_COMPLETE', 'merged:', totalMerged, 'duplicates');
  }

  return { merged: totalMerged };
}

/**
 * Find Orders by thread_id for thread-hint linking.
 * Returns orders where any source_email has matching thread_id.
 *
 * @param {string} thread_id
 * @param {string} merchant_domain
 * @returns {Promise<Order[]>}
 */
async function findOrdersByThread(thread_id, merchant_domain) {
  if (!thread_id) return [];

  const result = await chrome.storage.local.get([
    STORAGE_KEYS.ORDER_EMAILS_BY_ID,
    STORAGE_KEYS.ORDERS_BY_KEY,
  ]);

  const orderEmails = result[STORAGE_KEYS.ORDER_EMAILS_BY_ID] || {};
  const orders = result[STORAGE_KEYS.ORDERS_BY_KEY] || {};

  // Find email_ids in this thread
  const emailsInThread = Object.values(orderEmails).filter(
    e => e.thread_id === thread_id && e.merchant_domain === merchant_domain
  );

  if (emailsInThread.length === 0) return [];

  // Find orders containing these emails
  const matchingOrders = [];
  for (const order of Object.values(orders)) {
    if (order.merchant_domain !== merchant_domain) continue;

    const hasMatchingEmail = order.source_email_ids.some(
      email_id => emailsInThread.find(e => e.email_id === email_id)
    );

    if (hasMatchingEmail) {
      matchingOrders.push(order);
    }
  }

  return matchingOrders;
}
