/**
 * Smoke Tests for Scanner (scanner.js)
 *
 * Tests pure functions that don't require Chrome APIs or network access:
 * - extractOrderNumber
 * - normalizeMerchantDomain
 * - generateOrderKey
 * - detectCancelledOrders
 */

const scanner = loadModuleFunctions('modules/sync/scanner.js');

/**
 * Build a mock fetch for scanPurchases() integration tests. Responds to the
 * three Gmail endpoints scanner.js calls, keyed by a caller-supplied map of
 * message ID -> { metadataOk, fullOk } so each test controls exactly which
 * calls succeed or fail.
 */
function makeScanFetchMock({ messageIds, behaviors, searchCalls }) {
  return async (url) => {
    if (url.includes('/messages?q=')) {
      if (searchCalls) searchCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: messageIds.map(id => ({ id, threadId: id })) }),
      };
    }

    const idMatch = url.match(/\/messages\/([^?]+)\?/);
    const id = idMatch ? idMatch[1] : null;
    const behavior = behaviors[id] || { metadataOk: true, fullOk: true };

    if (url.includes('format=metadata')) {
      if (!behavior.metadataOk) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403 } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          internalDate: String(Date.now()),
          snippet: 'Your order has shipped',
          payload: { headers: [{ name: 'Subject', value: 'Order shipped' }, { name: 'From', value: 'orders@store.com' }] },
        }),
      };
    }

    if (url.includes('format=full')) {
      if (!behavior.fullOk) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403 } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          payload: { mimeType: 'text/plain', body: { data: Buffer.from('Order shipped').toString('base64') } },
        }),
      };
    }

    return { ok: false, status: 404, json: async () => ({ error: { errors: [{ reason: 'notFound' }], code: 404 } }) };
  };
}

// ============================================================
// extractOrderNumber
// ============================================================

describe('Scanner - extractOrderNumber', () => {
  it('extracts Amazon order number (3-7-7)', () => {
    assertEqual(
      scanner.extractOrderNumber('Your order 123-4567890-1234567 has shipped'),
      '123-4567890-1234567',
      'Amazon format'
    );
  });

  it('extracts Order # format', () => {
    assertEqual(
      scanner.extractOrderNumber('Order #ABC-12345 confirmed'),
      'ABC-12345',
      'Order # format'
    );
  });

  it('extracts Order #: format', () => {
    assertEqual(
      scanner.extractOrderNumber('Order #: WMT-98765 is on its way'),
      'WMT-98765',
      'Order #: format'
    );
  });

  it('extracts Confirmation # format', () => {
    assertEqual(
      scanner.extractOrderNumber('Confirmation #CONF-555'),
      'CONF-555',
      'Confirmation # format'
    );
  });

  it('returns null for no order number', () => {
    assertEqual(
      scanner.extractOrderNumber('Thank you for your purchase'),
      null,
      'No order number'
    );
  });

  it('returns null for null input', () => {
    assertEqual(scanner.extractOrderNumber(null), null, 'Null input');
  });

  it('returns null for empty string', () => {
    assertEqual(scanner.extractOrderNumber(''), null, 'Empty string');
  });
});

// ============================================================
// normalizeMerchantDomain
// ============================================================

describe('Scanner - normalizeMerchantDomain', () => {
  it('strips www prefix', () => {
    assertEqual(scanner.normalizeMerchantDomain('www.amazon.com'), 'amazon.com', 'www prefix');
  });

  it('strips shop prefix', () => {
    assertEqual(scanner.normalizeMerchantDomain('shop.nike.com'), 'nike.com', 'shop prefix');
  });

  it('strips store prefix', () => {
    assertEqual(scanner.normalizeMerchantDomain('store.apple.com'), 'apple.com', 'store prefix');
  });

  it('strips order prefix', () => {
    assertEqual(scanner.normalizeMerchantDomain('order.target.com'), 'target.com', 'order prefix');
  });

  it('strips email prefix', () => {
    assertEqual(scanner.normalizeMerchantDomain('email.nordstrom.com'), 'nordstrom.com', 'email prefix');
  });

  it('lowercases domain', () => {
    assertEqual(scanner.normalizeMerchantDomain('Amazon.COM'), 'amazon.com', 'Lowercases');
  });

  it('maps domain aliases', () => {
    assertEqual(scanner.normalizeMerchantDomain('iliabeauty.com'), 'ilia.com', 'Maps alias');
  });

  it('returns null for email service domains', () => {
    assertEqual(scanner.normalizeMerchantDomain('shopifyemail.com'), null, 'Shopify email → null');
    assertEqual(scanner.normalizeMerchantDomain('sendgrid.net'), null, 'SendGrid → null');
    assertEqual(scanner.normalizeMerchantDomain('klaviyo.com'), null, 'Klaviyo → null');
  });

  it('returns "unknown" for null input', () => {
    assertEqual(scanner.normalizeMerchantDomain(null), 'unknown', 'Null → unknown');
  });

  it('returns "unknown" for empty string', () => {
    assertEqual(scanner.normalizeMerchantDomain(''), 'unknown', 'Empty → unknown');
  });
});

// ============================================================
// generateOrderKey
// ============================================================

describe('Scanner - generateOrderKey', () => {
  it('uses domain + order_number when both present', () => {
    const card = {
      merchant_domain: 'amazon.com',
      order_number: '123-4567890-1234567',
    };
    assertEqual(
      scanner.generateOrderKey(card),
      'amazon.com::123-4567890-1234567',
      'domain::order_number'
    );
  });

  it('normalizes domain in key', () => {
    const card = {
      merchant_domain: 'www.Amazon.com',
      order_number: 'ABC-123',
    };
    assertEqual(
      scanner.generateOrderKey(card),
      'amazon.com::ABC-123',
      'Normalized domain'
    );
  });

  it('extracts order number from item_summary as fallback', () => {
    const card = {
      merchant_domain: 'amazon.com',
      item_summary: 'Your order 111-2222222-3333333 shipped',
    };
    assertEqual(
      scanner.generateOrderKey(card),
      'amazon.com::111-2222222-3333333',
      'Extracted from item_summary'
    );
  });

  it('falls back to item hash when no order number', () => {
    const card = {
      merchant_domain: 'target.com',
      item_summary: 'Nike Air Max Running Shoes',
    };
    const key = scanner.generateOrderKey(card);
    assert(key.startsWith('target.com::item::'), 'Uses item hash fallback');
  });

  it('falls back to card.id when nothing else available', () => {
    const card = {
      merchant_domain: 'target.com',
      id: 'backend-uuid-123',
    };
    assertEqual(scanner.generateOrderKey(card), 'backend-uuid-123', 'Falls back to id');
  });

  it('uses merchant name when domain is email service', () => {
    const card = {
      merchant_domain: 'shopifyemail.com',
      merchant: 'Allbirds',
      order_number: 'AB-5555',
    };
    const key = scanner.generateOrderKey(card);
    assert(key.startsWith('allbirds::'), 'Uses merchant name for email service domain');
  });

  it('produces deterministic keys', () => {
    const card = {
      merchant_domain: 'amazon.com',
      order_number: 'ORD-999',
    };
    const key1 = scanner.generateOrderKey(card);
    const key2 = scanner.generateOrderKey(card);
    assertEqual(key1, key2, 'Same input → same key');
  });
});

// ============================================================
// detectCancelledOrders
// ============================================================

describe('Scanner - detectCancelledOrders', () => {
  it('detects cancelled Amazon order from subject', () => {
    const metas = [{
      id: 'msg1',
      subject: 'Your order 123-4567890-1234567 has been cancelled',
      snippet: '',
    }];
    const result = scanner.detectCancelledOrders(metas);
    assert(result.has('123-4567890-1234567'), 'Detected cancelled order');
  });

  it('detects refund signal in subject', () => {
    const metas = [{
      id: 'msg2',
      subject: 'Refund issued for order 111-2222222-3333333',
      snippet: '',
    }];
    const result = scanner.detectCancelledOrders(metas);
    assert(result.has('111-2222222-3333333'), 'Detected refund order');
  });

  it('detects cancellation from body snippet', () => {
    const metas = [{
      id: 'msg3',
      subject: 'Update on order 999-8888888-7777777',
      snippet: 'Your order was cancelled due to payment issue',
    }];
    const result = scanner.detectCancelledOrders(metas);
    assert(result.has('999-8888888-7777777'), 'Detected from snippet');
  });

  it('returns empty set when no cancellations', () => {
    const metas = [{
      id: 'msg4',
      subject: 'Your order has shipped',
      snippet: 'Arriving tomorrow',
    }];
    const result = scanner.detectCancelledOrders(metas);
    assertEqual(result.size, 0, 'No cancellations');
  });

  it('handles empty input', () => {
    assertEqual(scanner.detectCancelledOrders([]).size, 0, 'Empty input');
  });

  it('handles multiple cancelled orders', () => {
    const metas = [
      { id: 'a', subject: 'Cancelled: 111-1111111-1111111', snippet: '' },
      { id: 'b', subject: 'Cancellation: 222-2222222-2222222', snippet: '' },
    ];
    const result = scanner.detectCancelledOrders(metas);
    assertEqual(result.size, 2, 'Two cancelled orders');
  });
});

// ============================================================
// classifyGmailError
// ============================================================

describe('Scanner - classifyGmailError', () => {
  it('classifies rateLimitExceeded as retryable', () => {
    const result = scanner.classifyGmailError(403, {
      error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403, message: 'Rate limit' },
    });
    assertEqual(result.retryable, true, 'rateLimitExceeded is retryable');
  });

  it('classifies userRateLimitExceeded as retryable', () => {
    const result = scanner.classifyGmailError(403, {
      error: { errors: [{ reason: 'userRateLimitExceeded' }], code: 403, message: 'User rate limit' },
    });
    assertEqual(result.retryable, true, 'userRateLimitExceeded is retryable');
  });

  it('classifies backendError as retryable', () => {
    const result = scanner.classifyGmailError(500, {
      error: { errors: [{ reason: 'backendError' }], code: 500, message: 'Backend Error' },
    });
    assertEqual(result.retryable, true, 'backendError is retryable');
  });

  it('classifies bare 429 as retryable even without a parsed reason', () => {
    const result = scanner.classifyGmailError(429, null);
    assertEqual(result.retryable, true, '429 is retryable');
  });

  it('classifies bare 502/503/504 as retryable', () => {
    assertEqual(scanner.classifyGmailError(502, null).retryable, true, '502 retryable');
    assertEqual(scanner.classifyGmailError(503, null).retryable, true, '503 retryable');
    assertEqual(scanner.classifyGmailError(504, null).retryable, true, '504 retryable');
  });

  it('classifies insufficientPermissions as terminal', () => {
    const result = scanner.classifyGmailError(403, {
      error: { errors: [{ reason: 'insufficientPermissions' }], code: 403, message: 'No access' },
    });
    assertEqual(result.retryable, false, 'insufficientPermissions is terminal');
  });

  it('classifies 400 as terminal', () => {
    assertEqual(scanner.classifyGmailError(400, null).retryable, false, '400 is terminal');
  });

  it('classifies 404 as terminal', () => {
    assertEqual(scanner.classifyGmailError(404, null).retryable, false, '404 is terminal');
  });
});

// ============================================================
// gmailRequest - retry/backoff behavior
// ============================================================

describe('Scanner - gmailRequest retry behavior', () => {
  it('retries a retryable error and succeeds on a later attempt', async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount++;
      if (callCount < 3) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403 } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) };
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', { fetch: mockFetch });
    const result = await sc.gmailRequest('/messages', 'fake-token');
    assertEqual(result, { messages: [] }, 'Eventually succeeds');
    assertEqual(callCount, 3, 'Retried twice before succeeding');
  });

  it('gives up after CONFIG.GMAIL_RETRY_MAX_ATTEMPTS and throws a retryable error', async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount++;
      return {
        ok: false,
        status: 403,
        json: async () => ({ error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403 } }),
      };
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', { fetch: mockFetch });
    let thrown = null;
    try {
      await sc.gmailRequest('/messages', 'fake-token');
    } catch (error) {
      thrown = error;
    }
    assert(thrown !== null, 'Throws after exhausting retries');
    assertEqual(thrown.retryable, true, 'Thrown error is marked retryable');
    assertEqual(callCount, 3, 'Attempted exactly GMAIL_RETRY_MAX_ATTEMPTS times (test config)');
  });

  it('does not retry a terminal error', async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount++;
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { errors: [{ reason: 'notFound' }], code: 404 } }),
      };
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', { fetch: mockFetch });
    let thrown = null;
    try {
      await sc.gmailRequest('/messages/abc', 'fake-token');
    } catch (error) {
      thrown = error;
    }
    assert(thrown !== null, 'Throws immediately');
    assertEqual(thrown.retryable, false, 'Thrown error is marked terminal');
    assertEqual(callCount, 1, 'Did not retry');
  });

  it('honors a Retry-After header over the computed backoff delay', async () => {
    let callCount = 0;
    let capturedDelay = null;
    const mockFetch = async () => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: false,
          status: 403,
          headers: { get: (name) => (name === 'Retry-After' ? '2' : null) },
          json: async () => ({ error: { errors: [{ reason: 'rateLimitExceeded' }], code: 403 } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) };
    };
    // Override setTimeout to capture the delay it was called with, and
    // invoke the callback immediately instead of actually waiting — keeps
    // this test fast while still verifying the exact delay value used.
    const mockSetTimeout = (fn, delay) => {
      capturedDelay = delay;
      fn();
      return 0;
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: mockFetch,
      setTimeout: mockSetTimeout,
    });
    await sc.gmailRequest('/messages', 'fake-token');

    assertEqual(capturedDelay, 2000,
      'Uses Retry-After value (2s) converted to ms, not the computed backoff delay');
  });
});

// ============================================================
// buildDateQuery
// ============================================================

describe('Scanner - buildDateQuery', () => {
  it('returns only newer_than when there is no cursor', () => {
    assertEqual(scanner.buildDateQuery(60, 0), 'newer_than:60d', 'No cursor, no after:');
  });

  it('adds after: in epoch seconds when a cursor exists', () => {
    const cursorMs = 1700000000000; // 2023-11-14T22:13:20.000Z
    const expectedSeconds = Math.floor(cursorMs / 1000);
    assertEqual(
      scanner.buildDateQuery(60, cursorMs),
      `newer_than:60d after:${expectedSeconds}`,
      'Includes after: in whole seconds'
    );
  });

  it('truncates (does not round) sub-second cursor values', () => {
    const cursorMs = 1700000000999; // .999s — should truncate to :1700000000, not round up
    assertEqual(
      scanner.buildDateQuery(60, cursorMs),
      'newer_than:60d after:1700000000',
      'Truncates toward zero'
    );
  });
});

// ============================================================
// scanPurchases - retryable vs terminal body-fetch failures
// ============================================================

describe('Scanner - scanPurchases error handling', () => {
  it('leaves a message unprocessed when body fetch exhausts retries on a rate limit', async () => {
    const markedProcessed = [];
    const fetchMock = makeScanFetchMock({
      messageIds: ['msg-retry-exhausted'],
      behaviors: { 'msg-retry-exhausted': { metadataOk: true, fullOk: false } },
    });

    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      markEmailProcessed: async (id) => { markedProcessed.push(id); },
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
    });

    const result = await sc.scanPurchases({ window_days: 60, incremental: false });

    assert(!markedProcessed.includes('msg-retry-exhausted'),
      'Rate-limited message is NOT marked processed — it will be retried next scan');
    assert(result.stats.errors > 0, 'Counted as an error, not silently dropped');
  });

  it('marks a message processed when body fetch fails for a terminal reason', async () => {
    const markedProcessed = [];
    // Terminal failure: simulate by making the "full" fetch return 404 (not retryable).
    const fetchMock = async (url) => {
      if (url.includes('/messages?q=')) {
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'msg-terminal', threadId: 'msg-terminal' }] }) };
      }
      if (url.includes('format=metadata')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            id: 'msg-terminal',
            internalDate: String(Date.now()),
            snippet: 'Your order has shipped',
            payload: { headers: [{ name: 'Subject', value: 'Order shipped' }, { name: 'From', value: 'orders@store.com' }] },
          }),
        };
      }
      if (url.includes('format=full')) {
        return { ok: false, status: 404, json: async () => ({ error: { errors: [{ reason: 'notFound' }], code: 404 } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: { errors: [] } }) };
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      markEmailProcessed: async (id) => { markedProcessed.push(id); },
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });

    assert(markedProcessed.includes('msg-terminal'),
      'Terminal failure IS marked processed — nothing to gain from retrying it');
  });
});

// ============================================================
// scanPurchases - per-cycle cap
// ============================================================

describe('Scanner - scanPurchases per-cycle cap', () => {
  it('stops collecting once MAX_MESSAGES_PER_SCAN_CYCLE is reached and reports capped', async () => {
    const messageIds = Array.from({ length: 5 }, (_, i) => `msg-${i}`);
    const behaviors = {};
    for (const id of messageIds) behaviors[id] = { metadataOk: true, fullOk: true };

    const processedBatches = [];
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 2, API_REQUEST_DELAY_MS: 0 },
      processEmailBatch: async (chunk) => {
        processedBatches.push(chunk);
        return { success: true, cards: [], stats: { cards_created: 0 } };
      },
    });

    const result = await sc.scanPurchases({ window_days: 60, incremental: false });

    assertEqual(result.stats.capped, true, 'Reports capped when the limit is hit');
    const totalSent = processedBatches.reduce((sum, chunk) => sum + chunk.length, 0);
    assertEqual(totalSent, 2, 'Only sends the capped number of messages to the backend');
  });

  it('reports capped: false and does not stop early when under the cap', async () => {
    const messageIds = ['msg-a', 'msg-b'];
    const behaviors = { 'msg-a': { metadataOk: true, fullOk: true }, 'msg-b': { metadataOk: true, fullOk: true } };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
    });

    const result = await sc.scanPurchases({ window_days: 60, incremental: false });
    assertEqual(result.stats.capped, false, 'Not capped when the full set fits');
  });

  it('does not advance the recurring cursor to "now" when capped', async () => {
    const messageIds = Array.from({ length: 3 }, (_, i) => `msg-${i}`);
    const behaviors = {};
    for (const id of messageIds) behaviors[id] = { metadataOk: true, fullOk: true };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    let updatedState = null;
    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 1, API_REQUEST_DELAY_MS: 0 },
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
      updateLastScanState: async (epoch_ms, internal_date_ms, window_days) => {
        updatedState = { epoch_ms, internal_date_ms, window_days };
      },
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });
    assertEqual(updatedState, null, 'updateLastScanState is NOT called when the scan was capped');
  });

  it('resumes correctly on a second call: already-handled messages are skipped via isEmailProcessed, and the capped cycle does not advance the cursor via the progressive per-chunk checkpoint', async () => {
    const messageIds = ['msg-0', 'msg-1', 'msg-2'];
    const behaviors = {};
    for (const id of messageIds) behaviors[id] = { metadataOk: true, fullOk: true };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    // Stateful processed-set shared across both calls, standing in for the
    // real chrome.storage.local-backed processed_email_ids map. scanPurchases
    // already calls markEmailProcessed itself after a successful backend
    // batch send (Phase 2+3) — no manual simulation needed here.
    const processed = new Set();
    const sentToBackend = [];
    // Stateful scan-state mock so the cursor actually persists between the
    // two scanPurchases() calls below, matching how refresh.js/store.js
    // behave in production (chrome.storage.local persists across calls).
    let scanState = { epoch_ms: 0, internal_date_ms: 0, window_days: 60 };
    const overrides = {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      // BATCH_CHUNK_SIZE: 1 (instead of the default 10) means the 2 messages
      // collected in a capped cycle form 2 separate backend chunks, so the
      // progressive per-chunk checkpoint actually gets a chance to fire
      // between them — without this, the bug this test guards against
      // wouldn't be reachable at all.
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 2, BATCH_CHUNK_SIZE: 1, API_REQUEST_DELAY_MS: 0 },
      isEmailProcessed: async (id) => processed.has(id),
      markEmailProcessed: async (id) => { processed.add(id); },
      getLastScanState: async () => ({ ...scanState }),
      updateLastScanState: async (epoch_ms, internal_date_ms, window_days) => {
        scanState = { epoch_ms, internal_date_ms, window_days };
      },
      processEmailBatch: async (chunk) => {
        for (const email of chunk) sentToBackend.push(email.email_id);
        return { success: true, cards: [], stats: { cards_created: 0 } };
      },
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', overrides);

    const first = await sc.scanPurchases({ window_days: 60, incremental: true });
    assertEqual(first.stats.capped, true, 'First call caps at 2 of the 3 candidates');
    assertEqual(sentToBackend.length, 2, 'First call sends exactly 2 messages to the backend');
    assertEqual(scanState.internal_date_ms, 0,
      'Cursor must NOT advance while capped, even via the progressive per-chunk checkpoint (2 chunks fire mid-cycle here)');

    const second = await sc.scanPurchases({ window_days: 60, incremental: true });
    assertEqual(second.stats.capped, false, 'Second call finishes the remaining candidate uncapped');
    assertEqual(sentToBackend.length, 3, 'All 3 messages sent across both calls, combined');
    assertEqual(new Set(sentToBackend).size, 3, 'No message is sent to the backend more than once');
  });
});

describe('Scanner - large-inbox sizing broadcast', () => {
  it('broadcasts a sizing phase with large=true when candidates exceed the per-cycle cap', async () => {
    const messageIds = Array.from({ length: 5 }, (_, i) => `msg-${i}`);
    const behaviors = {};
    for (const id of messageIds) behaviors[id] = { metadataOk: true, fullOk: true };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const broadcasts = [];
    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 2, API_REQUEST_DELAY_MS: 0 },
      refreshState: { gmailTabId: 'test-tab' },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: {
          get: async () => ({}),
          sendMessage: async (tabId, message) => { broadcasts.push(message); },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });

    const sizing = broadcasts.find((m) => m.phase === 'sizing');
    assert(sizing, 'A sizing-phase broadcast was sent');
    assertEqual(sizing.total, 5, 'Reports the true candidate count');
    assertEqual(sizing.large, true, 'Flags large when total exceeds the per-cycle cap');
  });

  it('broadcasts large=false when candidates fit within the per-cycle cap', async () => {
    const messageIds = ['msg-a'];
    const behaviors = { 'msg-a': { metadataOk: true, fullOk: true } };
    const fetchMock = makeScanFetchMock({ messageIds, behaviors });

    const broadcasts = [];
    const sc = loadModuleFunctions('modules/sync/scanner.js', {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      processEmailBatch: async () => ({ success: true, cards: [], stats: { cards_created: 0 } }),
      refreshState: { gmailTabId: 'test-tab' },
      chrome: {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { create: () => {}, clear: () => {}, get: async () => null },
        tabs: {
          get: async () => ({}),
          sendMessage: async (tabId, message) => { broadcasts.push(message); },
        },
        runtime: { id: 'test-extension-id' },
      },
    });

    await sc.scanPurchases({ window_days: 60, incremental: false });

    const sizing = broadcasts.find((m) => m.phase === 'sizing');
    assert(sizing, 'A sizing-phase broadcast was sent');
    assertEqual(sizing.large, false, 'Does not flag large when total fits the default per-cycle cap (150)');
  });
});
