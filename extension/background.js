/**
 * Reclaim Background Service Worker
 * Handles purchase email scanning and return tracking
 */

// InboxSDK MV3 pageWorld injection handler
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'inboxsdk__injectPageWorld' && sender.tab) {
    if (chrome.scripting) {
      let documentIds;
      let frameIds;
      if (sender.documentId) {
        documentIds = [sender.documentId];
      } else {
        frameIds = [sender.frameId];
      }
      chrome.scripting.executeScript({
        target: { tabId: sender.tab.id, documentIds, frameIds },
        world: 'MAIN',
        files: ['pageWorld.js'],
      });
      sendResponse(true);
    } else {
      sendResponse(false);
    }
    return true;
  }
});

// Load dependencies — order matters (later files can shadow earlier globals)
importScripts(
  'modules/shared/config.js',
  'modules/shared/utils.js',
  'modules/gmail/auth.js',
  'modules/storage/schema.js',
  'modules/storage/crypto.js',
  'modules/storage/resolution.js',
  'modules/storage/store.js',
  // Pipeline: Domain filter (P1) + Lifecycle/deadline computation (P8)
  'modules/pipeline/filter.js',
  // Generated from config/merchant_rules.yaml (npm run generate:return-windows)
  // -- must load before lifecycle.js, which reads DEFAULT_RETURN_WINDOWS.
  'modules/pipeline/default-return-windows.generated.js',
  'modules/pipeline/lifecycle.js',
  // Sync: Scanner & Refresh
  'modules/sync/scanner.js',
  'modules/sync/refresh.js',
  'modules/sync/reminders.js',
  // Enrichment: On-demand LLM extraction
  'modules/enrichment/evidence.js',
  'modules/enrichment/policy.js',
  // Diagnostics
  'modules/diagnostics/activity.js',
  'modules/diagnostics/logger.js',
  'modules/returns/api.js'
  // NOTE: linker.js, hints.js, classifier.js, extractor.js are NOT loaded.
  // They define the old local extraction pipeline (P2-P5), superseded by
  // the stateless backend API. Files are preserved for tests and reference.
);

watchForProblems('worker');

console.log(`🛒 Reclaim: Background service worker loaded v${CONFIG.VERSION}`);

// Top-level storage initialization — runs on every service worker wake.
// Safe to call multiple times (only fills missing defaults).
// Wrapped in try/catch so a backfill failure doesn't block all scans.
const storageReady = (async () => {
  await initializeStorage();
  try {
    await backfillMerchantIndex();
  } catch (e) {
    console.error('❌ Reclaim: Merchant index backfill failed (non-fatal):', e);
  }
})();

// Promise that resolves once onInstalled processing (including pipeline reset) is complete.
// Scans await this to avoid reading stale data during extension reload.
// Defaults to storageReady so scans on cold restart still wait for init.
let pipelineResetComplete = storageReady;

// Initialize refresh system (sets up tab listeners and periodic alarm)
initializeRefreshSystem();

initializeReminders();

/**
 * SEC-017: Message rate limiting to prevent DoS attacks via message flooding.
 * Tracks message counts per sender (by tab ID or extension URL).
 */
const MESSAGE_RATE_LIMIT = {
  maxMessages: CONFIG.MESSAGE_RATE_LIMIT_MAX,
  windowMs: CONFIG.MESSAGE_RATE_LIMIT_WINDOW_MS,
  counters: new Map(), // Map<senderId, { count: number, windowStart: number }>
  lastCleanup: 0,      // epoch ms of the last opportunistic sweep below
};

/**
 * SEC-017: Check if sender is within rate limit.
 * @param {chrome.runtime.MessageSender} sender
 * @returns {{ allowed: boolean, remaining: number }}
 */
function checkMessageRateLimit(sender) {
  const now = Date.now();
  const senderId = sender.tab?.id ?? sender.url ?? 'unknown';

  // Lazy cleanup, triggered by message traffic rather than a setInterval: a
  // service worker can be killed and restarted at any time, and a bare timer
  // doesn't survive that — it would silently stop firing with no error. This
  // sweep needs no persistence (a restart just starts a fresh Map), so it
  // doesn't need chrome.alarms either.
  if (now - MESSAGE_RATE_LIMIT.lastCleanup >= MESSAGE_RATE_LIMIT.windowMs * 2) {
    const expiredThreshold = now - MESSAGE_RATE_LIMIT.windowMs * 2;
    for (const [id, entry] of MESSAGE_RATE_LIMIT.counters) {
      if (entry.windowStart < expiredThreshold) {
        MESSAGE_RATE_LIMIT.counters.delete(id);
      }
    }
    MESSAGE_RATE_LIMIT.lastCleanup = now;
  }

  let entry = MESSAGE_RATE_LIMIT.counters.get(senderId);

  // Start new window if none exists or window expired
  if (!entry || (now - entry.windowStart) >= MESSAGE_RATE_LIMIT.windowMs) {
    entry = { count: 0, windowStart: now };
    MESSAGE_RATE_LIMIT.counters.set(senderId, entry);
  }

  // Check if within limit
  if (entry.count >= MESSAGE_RATE_LIMIT.maxMessages) {
    return { allowed: false, remaining: 0 };
  }

  // Increment and allow
  entry.count++;
  return {
    allowed: true,
    remaining: MESSAGE_RATE_LIMIT.maxMessages - entry.count,
  };
}

/**
 * SEC-008: Validate message sender is from a trusted source.
 * Trusted sources:
 * - Content scripts running on Gmail (sender.tab.url starts with https://mail.google.com/)
 * - Extension popup or sidebar pages (sender.url starts with chrome-extension://<our-id>)
 * - InboxSDK pageWorld injection (sender.tab exists, used during initialization)
 *
 * @param {chrome.runtime.MessageSender} sender
 * @returns {boolean}
 */
function isTrustedSender(sender) {
  const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;

  // Allow messages from extension pages (popup, sidebar)
  if (sender.url && sender.url.startsWith(extensionOrigin)) {
    return true;
  }

  // Allow messages from content scripts on Gmail
  if (sender.tab && sender.tab.url) {
    if (sender.tab.url.startsWith('https://mail.google.com/')) {
      return true;
    }
  }

  return false;
}

/**
 * Handle messages from content scripts and popup
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      // SEC-008: Validate sender before processing any message
      if (!isTrustedSender(sender)) {
        console.warn('🚫 Reclaim: Blocked message from untrusted sender:', sender);
        sendResponse({ success: false, error: 'Unauthorized sender' });
        return;
      }

      // SEC-017: Check rate limit before processing
      const rateCheck = checkMessageRateLimit(sender);
      if (!rateCheck.allowed) {
        console.warn('🚫 Reclaim: Rate limit exceeded for sender:', sender.tab?.id ?? sender.url);
        sendResponse({ success: false, error: 'Rate limit exceeded. Please slow down.' });
        return;
      }

      // SEC-002: Get authenticated user ID
      if (message.type === 'GET_AUTHENTICATED_USER_ID') {
        try {
          const userId = await getAuthenticatedUserId();
          sendResponse({ success: true, userId });
        } catch (error) {
          console.error('❌ Failed to get user ID:', error);
          sendResponse({ success: false, error: error.message });
        }
      }
      else if (message.type === 'SCAN_FOR_PURCHASES') {
        console.log('🛒 Manual refresh triggered...');
        try {
          const result = await onManualRefresh();
          console.log('📊 Scan result:', JSON.stringify(result));
          sendResponse(result);
        } catch (error) {
          console.error('❌ Scan failed:', error);
          sendResponse({ success: false, error: error.message });
        }
      }
      else if (message.type === 'GET_REFRESH_STATE') {
        const state = getRefreshState();
        sendResponse({ success: true, state });
      }
      else if (message.type === 'GET_RETURN_WATCH_ORDERS') {
        const { expiringSoon, active } = await getReturnWatchOrders();
        sendResponse({ success: true, expiringSoon, active });
      }
      else if (message.type === 'GET_ALL_PURCHASES') {
        const orders = await getAllPurchasesForDisplay();
        sendResponse({ success: true, orders });
      }
      else if (message.type === 'GET_VISIBLE_ORDERS') {
        const orders = await getVisibleOrders();
        sendResponse({ success: true, orders });
      }
      else if (message.type === 'GET_RETURNED_ORDERS') {
        const orders = await getReturnedOrders();
        sendResponse({ success: true, orders });
      }
      else if (message.type === 'RECOMPUTE_ORDER_DEADLINE') {
        if (!message.order_key || typeof message.order_key !== 'string') {
          sendResponse({ success: false, error: 'Invalid order_key' });
          return;
        }
        const order = await recomputeOrderDeadline(message.order_key);
        sendResponse({ success: true, order });
      }
      else if (message.type === 'RECOMPUTE_MERCHANT_DEADLINES') {
        if (!message.merchant_domain || typeof message.merchant_domain !== 'string') {
          sendResponse({ success: false, error: 'Invalid merchant_domain' });
          return;
        }
        const count = await recomputeMerchantDeadlines(message.merchant_domain);
        sendResponse({ success: true, updated_count: count });
      }
      // On-demand enrichment
      else if (message.type === 'ENRICH_ORDER') {
        if (!message.order_key || typeof message.order_key !== 'string') {
          sendResponse({ success: false, error: 'Invalid order_key' });
          return;
        }
        const result = await enrichOrder(message.order_key);
        sendResponse({ success: true, ...result });
      }
      else if (message.type === 'NEEDS_ENRICHMENT') {
        if (!message.order_key || typeof message.order_key !== 'string') {
          sendResponse({ success: false, error: 'Invalid order_key' });
          return;
        }
        const order = await getOrder(message.order_key);
        const needs = order ? needsEnrichment(order) : false;
        sendResponse({ success: true, needs_enrichment: needs });
      }
      // Diagnostics
      else if (message.type === 'RUN_DIAGNOSTICS') {
        const result = await runDiagnostics();
        sendResponse(result);
      }
      else if (message.type === 'GET_DIAGNOSTIC_SUMMARY') {
        const summary = await getDiagnosticSummary();
        sendResponse({ success: true, summary });
      }
      else if (message.type === 'CHECK_AUTH') {
        try {
          const token = await getAuthToken();
          sendResponse({ success: true, hasToken: !!token });
        } catch (error) {
          sendResponse({ success: false, error: error.message });
        }
      }
      // Storage operations for sidebar
      else if (message.type === 'GET_ALL_ORDERS') {
        const orders = await getAllOrders();
        sendResponse({ success: true, orders });
      }
      else if (message.type === 'GET_ORDERS_WITH_DEADLINES') {
        const orders = await getOrdersWithDeadlines();
        sendResponse({ success: true, orders });
      }
      else if (message.type === 'GET_ORDER') {
        if (!message.order_key || typeof message.order_key !== 'string') {
          sendResponse({ success: false, error: 'Invalid order_key' });
          return;
        }
        const order = await getOrder(message.order_key);
        sendResponse({ success: true, order });
      }
      else if (message.type === 'UPDATE_ORDER_STATUS') {
        const VALID_STATUSES = ['active', 'returned', 'dismissed'];
        if (!message.order_key || typeof message.order_key !== 'string') {
          sendResponse({ success: false, error: 'Invalid order_key' });
          return;
        }
        if (!VALID_STATUSES.includes(message.status)) {
          sendResponse({ success: false, error: 'Invalid status. Must be one of: ' + VALID_STATUSES.join(', ') });
          return;
        }
        const order = await updateOrderStatus(message.order_key, message.status);
        sendResponse({ success: true, order });
      }
      else if (message.type === 'GET_STORAGE_STATS') {
        const stats = await getStorageStats();
        sendResponse({ success: true, stats });
      }
      // Merchant rules operations
      else if (message.type === 'GET_MERCHANT_RULE') {
        if (!message.merchant_domain || typeof message.merchant_domain !== 'string') {
          sendResponse({ success: false, error: 'Invalid merchant_domain' });
          return;
        }
        const rule = await getMerchantRule(message.merchant_domain);
        sendResponse({ success: true, window_days: rule });
      }
      else if (message.type === 'SET_MERCHANT_RULE') {
        if (!message.merchant_domain || typeof message.merchant_domain !== 'string') {
          sendResponse({ success: false, error: 'Invalid merchant_domain' });
          return;
        }
        const days = parseInt(message.window_days, 10);
        if (isNaN(days) || days < 1 || days > 365) {
          sendResponse({ success: false, error: 'Invalid window_days. Must be 1-365.' });
          return;
        }
        await setMerchantRule(message.merchant_domain, days);
        sendResponse({ success: true });
      }
      else if (message.type === 'GET_ALL_MERCHANT_RULES') {
        const rules = await getAllMerchantRules();
        sendResponse({ success: true, rules });
      }
      else if (message.type === 'DELETE_MERCHANT_RULE') {
        if (!message.merchant_domain || typeof message.merchant_domain !== 'string') {
          sendResponse({ success: false, error: 'Invalid merchant_domain' });
          return;
        }
        await deleteMerchantRule(message.merchant_domain);
        sendResponse({ success: true });
      }
      // Run backfill migration for estimated_delivery_date
      else if (message.type === 'BACKFILL_ESTIMATED_DELIVERY_DATES') {
        try {
          console.log('🔄 Running estimated_delivery_date backfill...');
          const result = await backfillEstimatedDeliveryDates();
          console.log('✅ Backfill complete:', result);
          // Also reset scan state so emails get reprocessed with new logic
          await checkAllEmailsAgain();
          console.log('🔄 Scan state reset - emails will be reprocessed on next scan');
          sendResponse({ success: true, ...result });
        } catch (error) {
          console.error('❌ Backfill failed:', error);
          sendResponse({ success: false, error: error.message });
        }
      }
      // Update a single order's return date directly (local storage)
      else if (message.type === 'UPDATE_ORDER_RETURN_DATE') {
        try {
          if (!message.order_key || typeof message.order_key !== 'string') {
            sendResponse({ success: false, error: 'Invalid order_key' });
            return;
          }
          // Validate date format (YYYY-MM-DD)
          if (!message.return_by_date || !/^\d{4}-\d{2}-\d{2}$/.test(message.return_by_date)) {
            sendResponse({ success: false, error: 'Invalid return_by_date. Must be YYYY-MM-DD.' });
            return;
          }
          const parsedDate = new Date(message.return_by_date + 'T00:00:00');
          if (isNaN(parsedDate.getTime())) {
            sendResponse({ success: false, error: 'Invalid date value' });
            return;
          }
          const order = await getOrder(message.order_key);
          if (!order) {
            throw new Error('Order not found');
          }
          // Update the return_by_date
          order.return_by_date = message.return_by_date;
          // Set confidence to 'exact' since user explicitly set it
          order.deadline_confidence = 'exact';
          // So that no email replaces it
          order.return_by_date_entered = true;
          // Save the updated order
          const updatedOrder = await upsertOrder(order);
          sendResponse({ success: true, order: updatedOrder });
        } catch (error) {
          console.error('Failed to update order return date:', error);
          sendResponse({ success: false, error: error.message });
        }
      }
    } catch (error) {
      console.error('❌ Message handler error:', error);
      sendResponse({ success: false, error: error.message });
    }
  })();

  return true; // Keep message channel open for async response
});

/**
 * Handle extension install/update
 */
chrome.runtime.onInstalled.addListener((details) => {
  pipelineResetComplete = (async () => {
    // Wait for top-level storage init (idempotent, already running)
    await storageReady;

    if (details.reason === 'install') {
      console.log('🎉 Reclaim installed');
      await recordVersion('install', CONFIG.VERSION);
      // Onboarding now handled in-sidebar (returns-sidebar-inner.js)
      // SEC-002: User ID will be set lazily when auth happens via getAuthenticatedUserId()
      // Don't set default_user - proper user isolation requires real Google user ID
      // Initial scan will be triggered by refresh system when Gmail is opened
    } else if (details.reason === 'update') {
      console.log(`📦 Reclaim updated to v${CONFIG.VERSION}`);
      await recordVersion('update', CONFIG.VERSION);
      await checkAllEmailsAgain();
      console.log('🔄 Scan state reset — cards preserved, emails will be re-evaluated');
    }
  })();
});

// REMOVED: webNavigation re-injection - manifest.json content_scripts handles this
// The previous listener was causing duplicate script injections on every Gmail navigation
