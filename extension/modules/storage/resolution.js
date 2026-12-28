/**
 * Entity Resolution Module
 *
 * Pure functions that decide which stored order an email is about:
 * by its order number, or else by its items, their sizes and colors, and dates.
 *
 * Loaded via importScripts BEFORE store.js (no storage dependencies).
 * All functions are deterministic given their inputs.
 */

const RESOLUTION_LOG_PREFIX = '[ReturnWatch:Resolution]';

// Two shops can both have an order 1187, but not an order ILIA-12345. Keep in
// step with DISTINCTIVE_ORDER_NUMBER_LEN in reclaim/returns/extractor.py.
const DISTINCTIVE_ORDER_NUMBER_LEN = 6;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long after the expected arrival an email can still be about an order. */
const MAX_DAYS_LATE = 14;

/** How alike two names must be (0 to 1). A "Ribbed Tank Dress" isn't a "Ribbed Tank". */
const MIN_NAME_SIMILARITY = 0.8;

/** What an email with another version of the same item may still leave out. */
const LEFT_OUT_DETAILS_FACTOR = 0.9;

/**
 * Get the effective match time for an order (stable across rescans).
 * Fallback chain: match_time -> purchase_date -> created_at -> now.
 *
 * @param {Order} order
 * @returns {number} Timestamp in milliseconds
 */
function getEffectiveMatchTime(order) {
  const raw = order.match_time || order.purchase_date || order.created_at;
  if (!raw) return Date.now();
  return new Date(raw).getTime() || Date.now();
}

/**
 * Older versions saved the server's privacy mask ("[PHONE]8") as the order
 * number. Several orders can have the same mask, so it doesn't count as one.
 *
 * @param {Order} order
 * @returns {boolean}
 */
function hasOrderNumber(order) {
  return Boolean(order.order_id) && !order.order_id.includes('[');
}

/**
 * computeNormalizedMerchant() is defined in store.js (uses _resolutionStats state).
 * A shop can write from its own address and from its email service's.
 */
function isSameShop(a, b) {
  const name = (order) => (order.merchant_display_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return computeNormalizedMerchant(a) === computeNormalizedMerchant(b)
    || (name(a) !== '' && name(a) === name(b));
}

/** Whether two orders, or an order and a cancellation, have one order number. */
function isSameNumber(a, b) {
  if (!hasOrderNumber(a) || !hasOrderNumber(b)) return false;
  return a.order_id.toUpperCase() === b.order_id.toUpperCase()
    && (a.order_id.length >= DISTINCTIVE_ORDER_NUMBER_LEN || isSameShop(a, b));
}

// ============================================================
// ITEMS
// ============================================================

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'in', 'to', 'with',
  'by', 'on', 'at', 'from', 'is', 'it', 'its', 'your', 'my', 'this',
  'that', 'x', 'oz', 'ct', 'pk', 'pack', 'count', 'size', 'color', 'qty',
  'more', 'other', 'item', 'items',
]);

/** One spelling for each size. "Large" and "X-Large" must stay two sizes. */
const SIZE_SPELLINGS = [
  [/\b(?:xx|2x)[\s-]?(?:large|l)\b/g, 'xxl'],
  [/\b(?:extra|x)[\s-]?large\b/g, 'xl'],
  [/\b(?:extra|x)[\s-]?small\b/g, 'xs'],
  [/\blarge\b/g, 'l'],
  [/\bmedium\b/g, 'm'],
  [/\bsmall\b/g, 's'],
];

/**
 * Split an item summary into items, and each into its name and its details
 * (size, color, numbers): "Slip Dress - Navy / S, Belt" has two items.
 *
 * @param {string} summary
 * @returns {{name: Set<string>, details: Set<string>}[]} Empty for an unnamed item
 */
function parseItems(summary) {
  if (!summary || summary === UNNAMED_ITEM) return [];

  const wordsOf = (text) => text.replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !STOP_WORDS.has(word));
  const items = [];
  // At commas, but not the one in "Tank (Navy, Size S)"
  const text = SIZE_SPELLINGS.reduce((t, [spelling, size]) => t.replace(spelling, size), summary.toLowerCase());
  for (const part of text.split(/,(?![^(]*\))/)) {
    const [start, ...rest] = part.split(/ [-–—|/] |\(|\bin\b|\bcolou?r\b|\bsize\b/);
    const name = wordsOf(start);
    const details = rest.flatMap(wordsOf);
    const isName = (word) => !/\d/.test(word) && !/^(?:x*[sl]|m)$/.test(word);
    // "Tank - Navy, Size S" or "Tank, S": more about the item before it
    if (!name.some(isName)) {
      items.at(-1)?.details.push(...name, ...details);
    } else {
      items.push({ name: name.filter(isName), details: [...details, ...name.filter((word) => !isName(word))] });
    }
  }
  return items.map(({ name, details }) => ({ name: new Set(name), details: new Set(details) }));
}

/**
 * Compute Jaccard similarity between two sets.
 *
 * @param {Set<string>} setA
 * @param {Set<string>} setB
 * @returns {number} Value between 0 and 1
 */
function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1.0;
  if (setA.size === 0 || setB.size === 0) return 0.0;

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }

  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0.0 : intersection / union;
}

/** 0 for two different items, also if only the size or the color differs. */
function itemSimilarity(a, b) {
  // "Dress Navy" and "Dress (Navy)": what is a detail in one is one in the other.
  const [nameA, nameB] = [[a, b], [b, a]].map(([one, other]) =>
    new Set([...one.name].filter((word) => !other.details.has(word))));
  const [onlyA, onlyB] = [[a, b], [b, a]].map(([one, other]) =>
    [...one.details].filter((word) => !other.details.has(word) && !other.name.has(word)));
  const names = jaccardSimilarity(nameA, nameB);
  if (names < MIN_NAME_SIMILARITY || (onlyA.length > 0 && onlyB.length > 0)) return 0;
  return names * (onlyA.length + onlyB.length > 0 ? LEFT_OUT_DETAILS_FACTOR : 1);
}

/**
 * How well two lists of items fit, from 0 (not the same order) to 1 (the same
 * items). An email can name only a part of an order, such as one package.
 */
function itemsFit(itemsA, itemsB) {
  const [few, many] = [itemsA, itemsB].sort((a, b) => a.length - b.length);
  const best = few.map((item) => Math.max(...many.map((other) => itemSimilarity(item, other))));
  return best.includes(0) ? 0 : best.reduce((sum, value) => sum + value, 0) / many.length;
}

// ============================================================
// ORDER RESOLUTION
// ============================================================

/**
 * Whether the dates allow that two records are about one order. One of them is
 * the order, the other a later email about it.
 */
function datesFit(a, b) {
  const isOrder = hasOrderNumber(a) === hasOrderNumber(b)
    ? getEffectiveOrderTime(a) <= getEffectiveOrderTime(b) : hasOrderNumber(a);
  const [order, email] = isOrder ? [a, b] : [b, a];

  const time = (date) => Date.parse(date) || 0;
  const placed = getEffectiveOrderTime(order);
  const sent = Math.max(getEffectiveOrderTime(email), time(email.delivery_date));
  // An order date can be a day off: it has no time of day.
  if (sent < placed - DAY_MS) return false;
  if (sent > Math.max(placed, time(order.estimated_delivery_date)) + MAX_DAYS_LATE * DAY_MS) return false;

  // After an order has arrived, there's nothing to say about it, except about
  // the rest of it. The same item again is a new order.
  const items = parseItems(email.item_summary).length;
  const isRestOfOrder = items > 0 && parseItems(order.item_summary).length > items;
  return !order.delivery_date || sent <= time(order.delivery_date) + DAY_MS || isRestOfOrder;
}

function getEffectiveOrderTime(order) {
  return Date.parse(order.purchase_date) || getEffectiveMatchTime(order);
}

/**
 * Find the stored order that a new or incoming order is the same as.
 *   1. Identity match: the same order number or tracking number
 *   2. The same email, read again
 *   3. Without a number to go by: the items and the dates
 *
 * A wrong match hides an order and gives another one a wrong deadline. A missed
 * one only shows an order twice. So without a number, everything has to fit.
 *
 * @param {Order} newOrder - The incoming order to match
 * @param {Object} orders - All orders, decrypted (order_key -> Order)
 * @param {Object} [stats] - Optional stats counters to increment
 * @returns {string|null} Matched order_key, or null if no match
 */
function resolveMatchingOrder(newOrder, orders, stats) {
  const count = (name) => { if (stats) stats[name] = (stats[name] || 0) + 1; };
  const stored = Object.entries(orders)
    .filter(([key]) => key !== newOrder.order_key)
    .map(([key, order]) => ({ key, order }));

  // --- Match 1: Identity match ---
  const sameNumber = stored.find(({ order }) => isSameNumber(newOrder, order));
  if (sameNumber) {
    count('identity_order_id');
    console.log(RESOLUTION_LOG_PREFIX, 'IDENTITY_MATCH',
      'order_id:', newOrder.order_id, 'matched:', sameNumber.key);
    return sameNumber.key;
  }

  const sameTracking = newOrder.tracking_number
    && stored.find(({ order }) => order.tracking_number === newOrder.tracking_number);
  if (sameTracking) {
    count('identity_tracking');
    console.log(RESOLUTION_LOG_PREFIX, 'IDENTITY_MATCH',
      'tracking:', newOrder.tracking_number, 'matched:', sameTracking.key);
    return sameTracking.key;
  }

  // --- Match 2: Same email, read again ---
  // Every email has to match: the server may put a second order's on one card.
  const sameEmail = stored.find(({ order }) => !(hasOrderNumber(newOrder) && hasOrderNumber(order))
    && newOrder.source_email_ids?.length > 0
    && newOrder.source_email_ids.every((id) => order.source_email_ids?.includes(id)));
  if (sameEmail) return sameEmail.key;

  // The same item ordered again after a cancellation is a new order.
  if (newOrder.order_status === 'cancelled') return null;

  // --- Match 3: Items and dates ---
  const candidates = stored.filter(({ order }) => {
    if (order.order_status === 'cancelled' || !isSameShop(newOrder, order)) return false;
    // Two numbers that aren't the same are two orders or two shipments, however
    // alike the items are. That goes for a masked number too.
    const [newTracking, tracking] = [newOrder, order].map((o) => (o.tracking_number || '').trim().toUpperCase());
    if ((newOrder.order_id && order.order_id) || (newTracking && tracking && newTracking !== tracking)) {
      count('conflict_reject');
      return false;
    }
    return datesFit(newOrder, order);
  });

  const newItems = parseItems(newOrder.item_summary);
  const fitting = candidates
    .map(({ key, order }) => ({
      key, order, fit: itemsFit(newItems, parseItems(order.item_summary)),
    }))
    .filter(({ fit }) => fit > 0)
    // If the same item was ordered twice, the first one is sent first.
    .sort((a, b) => b.fit - a.fit || getEffectiveOrderTime(a.order) - getEffectiveOrderTime(b.order));

  // Without a name, it can only be told if there is no choice.
  const isOnlyChoice = candidates.length === 1
    && [newItems, parseItems(candidates[0].order.item_summary)].some((items) => items.length === 0);
  const match = fitting[0] || (isOnlyChoice ? candidates[0] : null);
  count(match ? 'fuzzy_match' : 'no_match');
  console.log(RESOLUTION_LOG_PREFIX, match ? 'FUZZY_MATCH' : 'NO_MATCH',
    'candidates:', candidates.length, ...(match ? ['matched:', match.key] : []));
  return match ? match.key : null;
}
