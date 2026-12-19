# Scanner Resilience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `scanPurchases()` survive a large (60-day) Gmail backlog without silently dropping
emails to rate-limit errors, without wasting Gmail API quota on already-processed mail, and
without any new backend access to a user's Gmail.

**Architecture:** Four surgical changes to the existing client-side scanner, no new
infrastructure: (1) exponential backoff + error classification inside `gmailRequest()`, (2) stop
marking retryable failures as permanently processed, (3) push the incremental date cutoff into
the Gmail search query itself, (4) cap the expensive per-cycle work and track backfill
completion so repeated scan triggers keep making forward progress until a 60-day backfill
finishes.

**Tech Stack:** Vanilla JS, Chrome Extension Manifest V3 (service worker), Gmail REST API,
custom sandboxed Node test runner (no Jest/Mocha — `extension/tests/unit/run-unit-tests.js`).

## Global Constraints

- Follow `CLAUDE.md`'s module import convention and existing code style (no new build tooling,
  no new dependencies).
- No new standing Gmail credential anywhere in the backend. All Gmail API calls remain in
  `extension/modules/sync/scanner.js`, using the token `chrome.identity.getAuthToken()` already
  provides.
- No changes to the backend API, storage schema, or batch-processing endpoint.
- Every new piece of logic must be unit-testable via the existing sandboxed test runner
  (`npm test` in `extension/`) — no new test framework.
- Commit after each task.

---

### Task 1: Test runner support for async tests and per-test mocking

**Files:**
- Modify: `extension/tests/unit/run-unit-tests.js`

**Interfaces:**
- Produces: `it(name, fn)` now correctly awaits a promise-returning `fn` before the suite
  summary prints, instead of silently losing its pass/fail result. `loadModuleFunctions(modulePath, overrides = {})` — a new optional second parameter that lets a
  test override any sandbox global (e.g. `fetch`, `chrome.storage.local`) for that one module
  load, without touching the shared defaults other tests rely on.

Every later task's tests depend on both of these.

- [ ] **Step 1: Add a pending-promise queue and make `it()` async-aware**

In `extension/tests/unit/run-unit-tests.js`, find:

```js
// Test state
let totalPassed = 0;
let totalFailed = 0;
let currentSuite = '';
```

Replace with:

```js
// Test state
let totalPassed = 0;
let totalFailed = 0;
let currentSuite = '';
// Promises returned by async `it()` callbacks — awaited before the summary prints,
// since require()'ing a test file only runs it synchronously up to the first await.
const pendingTests = [];
```

- [ ] **Step 2: Make `it()` track async failures correctly**

Find:

```js
/**
 * Define a test case
 */
function it(name, fn) {
  try {
    fn();
  } catch (error) {
    console.log(`  ${colors.red}✗${colors.reset} ${name}`);
    console.log(`    ${colors.red}Error: ${error.message}${colors.reset}`);
    totalFailed++;
  }
}
```

Replace with:

```js
/**
 * Define a test case. Supports both sync and async (Promise-returning) `fn`.
 * Async failures are tracked via `pendingTests` and awaited before the run ends,
 * since the synchronous `require()` of a test file returns long before any
 * `await` inside an async `it()` callback resolves.
 */
function it(name, fn) {
  let result;
  try {
    result = fn();
  } catch (error) {
    console.log(`  ${colors.red}✗${colors.reset} ${name}`);
    console.log(`    ${colors.red}Error: ${error.message}${colors.reset}`);
    totalFailed++;
    return;
  }

  if (result && typeof result.then === 'function') {
    pendingTests.push(
      result.catch(error => {
        console.log(`  ${colors.red}✗${colors.reset} ${name}`);
        console.log(`    ${colors.red}Error: ${error.message}${colors.reset}`);
        totalFailed++;
      })
    );
  }
}
```

- [ ] **Step 3: Await pending tests before printing the summary**

Find:

```js
  for (const file of testFiles) {
    const testPath = path.join(__dirname, file);
    if (fs.existsSync(testPath)) {
      console.log(`\n${colors.yellow}▶ Running ${file}${colors.reset}`);
      try {
        require(testPath);
      } catch (error) {
        console.error(`${colors.red}Error in ${file}: ${error.message}${colors.reset}`);
        console.error(error.stack);
      }
    } else {
      console.log(`${colors.yellow}⚠ Skipping ${file} (not found)${colors.reset}`);
    }
  }

  // Print summary
```

Replace with:

```js
  for (const file of testFiles) {
    const testPath = path.join(__dirname, file);
    if (fs.existsSync(testPath)) {
      console.log(`\n${colors.yellow}▶ Running ${file}${colors.reset}`);
      try {
        require(testPath);
      } catch (error) {
        console.error(`${colors.red}Error in ${file}: ${error.message}${colors.reset}`);
        console.error(error.stack);
      }
    } else {
      console.log(`${colors.yellow}⚠ Skipping ${file} (not found)${colors.reset}`);
    }
  }

  // Wait for any async `it()` callbacks to finish before counting results.
  await Promise.all(pendingTests);

  // Print summary
```

- [ ] **Step 4: Add the `overrides` parameter to `loadModuleFunctions`**

Find:

```js
/**
 * Load module and extract functions defined at global scope
 */
function loadModuleFunctions(modulePath) {
  const absolutePath = path.resolve(__dirname, '../../', modulePath);
  const code = fs.readFileSync(absolutePath, 'utf-8');

  // Get shared context with constants and utilities
  const context = { ...initSharedContext() };
```

Replace with:

```js
/**
 * Load module and extract functions defined at global scope.
 * @param {string} modulePath - Path relative to the extension root.
 * @param {Object} [overrides] - Sandbox globals to override for this load only
 *   (e.g. a custom `fetch`, `chrome.storage.local`, or a stubbed dependency).
 *   Does not mutate the shared context other tests use.
 */
function loadModuleFunctions(modulePath, overrides = {}) {
  const absolutePath = path.resolve(__dirname, '../../', modulePath);
  const code = fs.readFileSync(absolutePath, 'utf-8');

  // Get shared context with constants and utilities, then layer overrides on top
  const context = { ...initSharedContext(), ...overrides };
```

- [ ] **Step 5: Verify no regression in the existing suite**

Run: `cd extension && npm test`
Expected: Same pass count as before this change (check the "SUMMARY" line — failures: 0), since
no existing test returns a promise from `it()` yet.

- [ ] **Step 6: Verify async support works, with a throwaway script (not committed)**

Run:

```bash
cd extension && node -e "
require('./tests/unit/run-unit-tests.js');
" 2>&1 | head -5
```

This just confirms the file still loads without a syntax error (the real functional proof comes
from Task 4's async retry tests, which depend on this). Expected: no error, test suite runs as
before.

- [ ] **Step 7: Commit**

```bash
git add extension/tests/unit/run-unit-tests.js
git commit -m "test: support async it() blocks and per-test mock overrides

Needed to unit-test the Gmail retry/backoff logic (async, timer-based)
and anything that needs a custom fetch/chrome.storage mock, without
polluting the shared test context other suites rely on."
```

---

### Task 2: Config constants for retry/backoff and scan capping

**Files:**
- Modify: `extension/modules/shared/config.js`
- Modify: `extension/tests/unit/run-unit-tests.js` (test-harness CONFIG stub)
- Create: `extension/tests/unit/config.test.js`
- Modify: `extension/tests/unit/run-unit-tests.js` (`testFiles` list)

**Interfaces:**
- Produces: `CONFIG.GMAIL_RETRY_BASE_MS`, `CONFIG.GMAIL_RETRY_MAX_MS`,
  `CONFIG.GMAIL_RETRY_MAX_ATTEMPTS`, `CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE` — consumed by Task 4
  (backoff) and Task 7 (cap).

- [ ] **Step 1: Write the failing test**

Create `extension/tests/unit/config.test.js`:

```js
/**
 * Config Constants Tests
 *
 * config.js is a plain CommonJS module (exports CONFIG), so it can be
 * required directly in Node — no sandbox needed.
 */

const CONFIG = require('../../modules/shared/config.js');

describe('Config - Gmail retry/backoff constants', () => {
  it('has a base retry delay of at least 1000ms (Gmail API guidance)', () => {
    assert(CONFIG.GMAIL_RETRY_BASE_MS >= 1000, 'Base delay >= 1000ms');
  });

  it('has a max retry delay greater than the base delay', () => {
    assert(CONFIG.GMAIL_RETRY_MAX_MS > CONFIG.GMAIL_RETRY_BASE_MS, 'Max > base');
  });

  it('has a positive max attempt count', () => {
    assert(CONFIG.GMAIL_RETRY_MAX_ATTEMPTS > 0, 'Max attempts > 0');
  });
});

describe('Config - Scan cap constants', () => {
  it('has a positive per-cycle message cap', () => {
    assert(CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE > 0, 'Cap > 0');
  });
});
```

- [ ] **Step 2: Register the new test file and run to verify it fails**

In `extension/tests/unit/run-unit-tests.js`, find:

```js
  const testFiles = [
    'filter.test.js',
    'classifier.test.js',
    'extractor.test.js',
    'evidence.test.js',
    'lifecycle.test.js',
    'resolution.test.js',
    'scanner.test.js',
  ];
```

Replace with:

```js
  const testFiles = [
    'config.test.js',
    'filter.test.js',
    'classifier.test.js',
    'extractor.test.js',
    'evidence.test.js',
    'lifecycle.test.js',
    'resolution.test.js',
    'scanner.test.js',
  ];
```

Run: `cd extension && npm test`
Expected: FAIL — `config.test.js` errors with `CONFIG.GMAIL_RETRY_BASE_MS` comparisons against
`undefined` (the constants don't exist yet).

- [ ] **Step 3: Add the constants to `config.js`**

In `extension/modules/shared/config.js`, find:

```js
  // --- Gmail API ---
  API_REQUEST_DELAY_MS: 100,
  MAX_MESSAGES_PER_QUERY: 100,
```

Replace with:

```js
  // --- Gmail API ---
  API_REQUEST_DELAY_MS: 100,
  MAX_MESSAGES_PER_QUERY: 100,

  // --- Gmail API Retry/Backoff ---
  // Google's own guidance: start retry periods at least one second after the error.
  GMAIL_RETRY_BASE_MS: 1000,
  GMAIL_RETRY_MAX_MS: 16000,
  GMAIL_RETRY_MAX_ATTEMPTS: 5,

  // --- Backfill ---
  // Caps how many messages get a full body fetch + backend extraction per
  // scanPurchases() invocation, so a large backlog survives across multiple
  // scan cycles instead of one long burst.
  MAX_MESSAGES_PER_SCAN_CYCLE: 150,
```

- [ ] **Step 4: Add matching stub values to the test harness**

In `extension/tests/unit/run-unit-tests.js`, find the `CONFIG` stub inside
`initSharedContext()`:

```js
    // Minimal CONFIG stub for modules that reference config constants
    CONFIG: {
      VERSION: '0.0.0-test',
      API_BASE_URL: 'http://localhost:8000',
      GMAIL_API_BASE: 'https://www.googleapis.com/gmail/v1/users/me',
      API_REQUEST_DELAY_MS: 0,
      MAX_MESSAGES_PER_QUERY: 100,
      BATCH_CHUNK_SIZE: 10,
      MESSAGE_RATE_LIMIT_MAX: 100,
      MESSAGE_RATE_LIMIT_WINDOW_MS: 1000,
      VERBOSE_LOGGING: false,
    },
```

Replace with:

```js
    // Minimal CONFIG stub for modules that reference config constants
    CONFIG: {
      VERSION: '0.0.0-test',
      API_BASE_URL: 'http://localhost:8000',
      GMAIL_API_BASE: 'https://www.googleapis.com/gmail/v1/users/me',
      API_REQUEST_DELAY_MS: 0,
      MAX_MESSAGES_PER_QUERY: 100,
      BATCH_CHUNK_SIZE: 10,
      MESSAGE_RATE_LIMIT_MAX: 100,
      MESSAGE_RATE_LIMIT_WINDOW_MS: 1000,
      VERBOSE_LOGGING: false,
      // Tiny values so retry/backoff tests run in milliseconds, not seconds.
      GMAIL_RETRY_BASE_MS: 1,
      GMAIL_RETRY_MAX_MS: 4,
      GMAIL_RETRY_MAX_ATTEMPTS: 3,
      MAX_MESSAGES_PER_SCAN_CYCLE: 150,
    },
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all `config.test.js` assertions pass, and the rest of the suite is unaffected.

- [ ] **Step 6: Commit**

```bash
git add extension/modules/shared/config.js extension/tests/unit/run-unit-tests.js extension/tests/unit/config.test.js
git commit -m "feat: add Gmail retry/backoff and scan-cap config constants"
```

---

### Task 3: Backfill-completion storage key

**Files:**
- Modify: `extension/modules/storage/schema.js`
- Modify: `extension/modules/storage/store.js`
- Create: `extension/tests/unit/store.test.js`
- Modify: `extension/tests/unit/run-unit-tests.js` (`testFiles` list)

**Interfaces:**
- Produces: `getBackfillComplete(): Promise<boolean>`, `setBackfillComplete(value: boolean): Promise<void>` — consumed by Task 8 (`refresh.js`).

- [ ] **Step 1: Write the failing test**

Create `extension/tests/unit/store.test.js`:

```js
/**
 * Storage Store Tests — backfill-completion flag
 *
 * store.js is loaded via the sandbox like scanner.js. Since the shared
 * chrome.storage.local stub is a no-op (always returns {}), this test
 * supplies its own stateful in-memory mock via the `overrides` parameter
 * so get/set round-trip correctly within a single test.
 */

function makeStatefulChromeStorage() {
  const data = {};
  return {
    local: {
      get: async (keys) => {
        if (typeof keys === 'string') return { [keys]: data[keys] };
        if (Array.isArray(keys)) {
          const result = {};
          for (const k of keys) result[k] = data[k];
          return result;
        }
        return { ...data };
      },
      set: async (obj) => {
        Object.assign(data, obj);
      },
    },
  };
}

describe('Store - getBackfillComplete / setBackfillComplete', () => {
  it('defaults to false when never set', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    const result = await store.getBackfillComplete();
    assertEqual(result, false, 'Defaults to false');
  });

  it('returns true after being set true', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    await store.setBackfillComplete(true);
    const result = await store.getBackfillComplete();
    assertEqual(result, true, 'Reflects the set value');
  });

  it('can be set back to false', async () => {
    const chromeMock = makeStatefulChromeStorage();
    const store = loadModuleFunctions('modules/storage/store.js', { chrome: chromeMock });
    await store.setBackfillComplete(true);
    await store.setBackfillComplete(false);
    const result = await store.getBackfillComplete();
    assertEqual(result, false, 'Can be reset');
  });
});
```

- [ ] **Step 2: Register the test file and run to verify it fails**

In `extension/tests/unit/run-unit-tests.js`, add `'store.test.js'` to `testFiles` (after
`'config.test.js'`):

```js
  const testFiles = [
    'config.test.js',
    'store.test.js',
    'filter.test.js',
    'classifier.test.js',
    'extractor.test.js',
    'evidence.test.js',
    'lifecycle.test.js',
    'resolution.test.js',
    'scanner.test.js',
  ];
```

Run: `cd extension && npm test`
Expected: FAIL — `store.getBackfillComplete is not a function`.

- [ ] **Step 3: Add the storage key**

In `extension/modules/storage/schema.js`, find:

```js
  TEMPLATE_CACHE: 'template_cache',
  // Merchant index for entity resolution
  ORDER_KEYS_BY_MERCHANT: 'order_keys_by_merchant',
  // Onboarding
  ONBOARDING_COMPLETED: 'onboarding_completed',
};
```

Replace with:

```js
  TEMPLATE_CACHE: 'template_cache',
  // Merchant index for entity resolution
  ORDER_KEYS_BY_MERCHANT: 'order_keys_by_merchant',
  // Onboarding
  ONBOARDING_COMPLETED: 'onboarding_completed',
  // Whether the initial full-history backfill has reached the end of its
  // window without being capped — gates which scan window triggerScan() uses.
  BACKFILL_COMPLETE: 'backfill_complete',
};
```

- [ ] **Step 4: Add the get/set functions to `store.js`**

In `extension/modules/storage/store.js`, find:

```js
async function updateLastScanState(epoch_ms, internal_date_ms, window_days = 14) {
  await chrome.storage.local.set({
    [STORAGE_KEYS.LAST_SCAN_EPOCH_MS]: epoch_ms,
    [STORAGE_KEYS.LAST_SCAN_INTERNAL_DATE_MS]: internal_date_ms,
    [STORAGE_KEYS.LAST_SCAN_WINDOW_DAYS]: window_days,
  });
}
```

Replace with:

```js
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
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all three `store.test.js` assertions pass.

- [ ] **Step 6: Commit**

```bash
git add extension/modules/storage/schema.js extension/modules/storage/store.js extension/tests/unit/store.test.js extension/tests/unit/run-unit-tests.js
git commit -m "feat: add backfillComplete storage flag"
```

---

### Task 4: Gmail error classification and retry/backoff in `gmailRequest()`

**Files:**
- Modify: `extension/modules/sync/scanner.js`
- Modify: `extension/tests/unit/scanner.test.js`

**Interfaces:**
- Consumes: `CONFIG.GMAIL_RETRY_BASE_MS`, `CONFIG.GMAIL_RETRY_MAX_MS`,
  `CONFIG.GMAIL_RETRY_MAX_ATTEMPTS` (Task 2).
- Produces: `classifyGmailError(status, bodyJson): {retryable: boolean, reason: string}` (pure,
  exported for testing). `gmailRequest()`'s thrown errors now carry `.retryable` and `.status`.
  Consumed by Task 5 and Task 7's tests.

- [ ] **Step 1: Write the failing tests**

In `extension/tests/unit/scanner.test.js`, add at the end of the file (after the last
`describe` block, which currently ends with the `detectCancelledOrders` suite):

```js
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
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && npm test`
Expected: FAIL — `scanner.classifyGmailError is not a function`.

- [ ] **Step 3: Implement `classifyGmailError()` and the retry loop in `gmailRequest()`**

In `extension/modules/sync/scanner.js`, find:

```js
/**
 * Make an authenticated Gmail API request.
 *
 * @param {string} endpoint - API endpoint (relative to base)
 * @param {string} token - OAuth token
 * @param {Object} [options] - Fetch options
 * @returns {Promise<Object>} Response JSON
 */
async function gmailRequest(endpoint, token, options = {}) {
  const url = `${GMAIL_API_BASE}${endpoint}`;

  const response = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error = new Error(`Gmail API error: ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return response.json();
}
```

Replace with:

```js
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
 * Sleep for specified milliseconds (local copy to avoid a cross-module
 * dependency ordering requirement — modules/shared/utils.js already defines
 * an identical `sleep`, loaded earlier via importScripts in the real
 * extension, but scanner.js shouldn't assume load order in tests).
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all `classifyGmailError` and `gmailRequest retry behavior` assertions pass.

- [ ] **Step 5: Commit**

```bash
git add extension/modules/sync/scanner.js extension/tests/unit/scanner.test.js
git commit -m "feat: add exponential backoff and error classification to gmailRequest()

Gmail's own docs recommend exponential backoff for rateLimitExceeded /
userRateLimitExceeded / backendError. Previously any non-OK response
threw immediately, which is what turned a rate-limit burst into
permanently lost emails downstream."
```

---

### Task 5: Stop permanently losing emails on retryable body-fetch failures

**Files:**
- Modify: `extension/modules/sync/scanner.js`
- Modify: `extension/tests/unit/scanner.test.js`

**Interfaces:**
- Consumes: `error.retryable` from Task 4's `gmailRequest()`.
- Produces: `scanPurchases()`'s `stats.errors` now counts retry-exhausted body-fetch failures
  separately from terminal ones; such messages are left unmarked for the next scan to retry.

- [ ] **Step 1: Write the failing test**

In `extension/tests/unit/scanner.test.js`, add a new suite. This drives `scanPurchases()`
directly with a mock `fetch`, so first add a small shared helper near the top of the file
(right after `const scanner = loadModuleFunctions('modules/sync/scanner.js');`):

```js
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
```

Then add the test suite:

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && npm test`
Expected: FAIL on the first new test — today's code marks `msg-retry-exhausted` processed
regardless of error type, so `markedProcessed.includes('msg-retry-exhausted')` is true.

- [ ] **Step 3: Fix the catch block**

In `extension/modules/sync/scanner.js`, find:

```js
      // Fetch full email body
      let body = '';
      let body_html = null;
      try {
        const fullMessage = await getFullMessage(await getValidToken(), messageId);
        body = extractBodyFromPayload(fullMessage.payload);
        // Also extract HTML body for better extraction
        body_html = extractHtmlBodyFromPayload(fullMessage.payload);
      } catch (error) {
        console.warn(SCANNER_LOG_PREFIX, 'Failed to fetch body:', messageId, error.message);
        await markEmailProcessed(messageId);
        stats.processed++;
        continue;
      }
```

Replace with:

```js
      // Fetch full email body
      let body = '';
      let body_html = null;
      try {
        const fullMessage = await getFullMessage(await getValidToken(), messageId);
        body = extractBodyFromPayload(fullMessage.payload);
        // Also extract HTML body for better extraction
        body_html = extractHtmlBodyFromPayload(fullMessage.payload);
      } catch (error) {
        console.warn(SCANNER_LOG_PREFIX, 'Failed to fetch body:', messageId, error.message);
        if (error.retryable) {
          // Transient (rate limit, backend error) — leave unmarked so the
          // next scan retries it instead of losing it permanently.
          stats.errors++;
        } else {
          // Terminal (bad request, not found, malformed) — nothing to gain
          // from retrying.
          await markEmailProcessed(messageId);
          stats.processed++;
        }
        continue;
      }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — both new tests pass, full suite still green.

- [ ] **Step 5: Commit**

```bash
git add extension/modules/sync/scanner.js extension/tests/unit/scanner.test.js
git commit -m "fix: don't permanently mark an email processed on a retryable error

A transient rate-limit failure during body fetch previously marked the
email processed forever, silently dropping real purchases. Terminal
failures still get marked processed since there's nothing to retry."
```

---

### Task 6: Push the incremental date cutoff into the Gmail search query

**Files:**
- Modify: `extension/modules/sync/scanner.js`
- Modify: `extension/tests/unit/scanner.test.js`

**Interfaces:**
- Produces: `buildDateQuery(window_days, lastScanInternalDateMs)` (pure, exported for testing).

- [ ] **Step 1: Write the failing test**

In `extension/tests/unit/scanner.test.js`, add:

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && npm test`
Expected: FAIL — `scanner.buildDateQuery is not a function`.

- [ ] **Step 3: Implement `buildDateQuery()` and use it in `scanPurchases()`**

`buildDateQuery` must be a top-level function (the test runner's `extractFunctionNames` regex
only picks up top-level `function` declarations), and it's called with
`lastScan.internal_date_ms`, which isn't known until `getLastScanState()` resolves inside
`scanPurchases()` — so it's defined just above `scanPurchases` and called from within it.

In `extension/modules/sync/scanner.js`, find:

```js
  // SEC-002: Get authenticated user ID (never use default_user)
  const user_id = await getAuthenticatedUserId();

  // Get last scan state for incremental
  const lastScan = await getLastScanState();

  // Build date constraint for query
  const dateQuery = `newer_than:${window_days}d`;
```

Replace with:

```js
  // SEC-002: Get authenticated user ID (never use default_user)
  const user_id = await getAuthenticatedUserId();

  // Get last scan state for incremental
  const lastScan = await getLastScanState();

  // Build date constraint for query. When incremental and a cursor exists,
  // this excludes already-scanned messages at the query level — see
  // buildDateQuery() below.
  const dateQuery = buildDateQuery(window_days, incremental ? lastScan.internal_date_ms : 0);
```

Then add the top-level `buildDateQuery` function definition just above `scanPurchases`. Find:

```js
/**
 * Scan Gmail for purchase emails and process them as a batch.
 *
 * Flow:
 * 1. Collect — Loop through messages, apply local filter, fetch body for those that pass
 * 2. Batch send — Send all collected emails to POST /api/returns/process-batch
 * 3. Store — Clear stale orders, upsert each returned card into local storage
 * 4. Post-scan — Local cancellation detection as safety net
 *
 * @param {Object} options
 * @param {number} [options.window_days=14] - How many days back to scan
 * @param {boolean} [options.incremental=true] - Use incremental scanning
 * @returns {Promise<ScanResult>}
 */
async function scanPurchases(options = {}) {
```

Replace with:

```js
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
 * Scan Gmail for purchase emails and process them as a batch.
 *
 * Flow:
 * 1. Collect — Loop through messages, apply local filter, fetch body for those that pass
 * 2. Batch send — Send all collected emails to POST /api/returns/process-batch
 * 3. Store — Clear stale orders, upsert each returned card into local storage
 * 4. Post-scan — Local cancellation detection as safety net
 *
 * @param {Object} options
 * @param {number} [options.window_days=14] - How many days back to scan
 * @param {boolean} [options.incremental=true] - Use incremental scanning
 * @returns {Promise<ScanResult>}
 */
async function scanPurchases(options = {}) {
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all three `buildDateQuery` tests pass, full suite still green.

- [ ] **Step 5: Commit**

```bash
git add extension/modules/sync/scanner.js extension/tests/unit/scanner.test.js
git commit -m "perf: push the incremental scan cutoff into the Gmail search query

Previously every already-processed message in the matched set still
cost a full metadata API call before being discarded client-side.
Pushing the cutoff into the search query (after:<epoch_seconds>) means
Gmail's own index excludes them before any call is made."
```

---

### Task 7: Cap expensive per-cycle work and track `stats.capped`

**Files:**
- Modify: `extension/modules/sync/scanner.js`
- Modify: `extension/tests/unit/scanner.test.js`

**Interfaces:**
- Consumes: `CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE` (Task 2).
- Produces: `ScanResult.stats.capped: boolean` — consumed by Task 8 (`refresh.js`).

- [ ] **Step 1: Write the failing test**

In `extension/tests/unit/scanner.test.js`, add:

```js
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

  it('resumes correctly on a second call: already-handled messages are skipped via isEmailProcessed', async () => {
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
    const overrides = {
      fetch: fetchMock,
      getAuthToken: async () => 'fake-token',
      CONFIG: { ...require('../../modules/shared/config.js'), MAX_MESSAGES_PER_SCAN_CYCLE: 2, API_REQUEST_DELAY_MS: 0 },
      isEmailProcessed: async (id) => processed.has(id),
      markEmailProcessed: async (id) => { processed.add(id); },
      processEmailBatch: async (chunk) => {
        for (const email of chunk) sentToBackend.push(email.email_id);
        return { success: true, cards: [], stats: { cards_created: 0 } };
      },
    };

    const sc = loadModuleFunctions('modules/sync/scanner.js', overrides);

    const first = await sc.scanPurchases({ window_days: 60, incremental: false });
    assertEqual(first.stats.capped, true, 'First call caps at 2 of the 3 candidates');
    assertEqual(sentToBackend.length, 2, 'First call sends exactly 2 messages to the backend');

    const second = await sc.scanPurchases({ window_days: 60, incremental: false });
    assertEqual(second.stats.capped, false, 'Second call finishes the remaining candidate uncapped');
    assertEqual(sentToBackend.length, 3, 'All 3 messages sent across both calls, combined');
    assertEqual(new Set(sentToBackend).size, 3, 'No message is sent to the backend more than once');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd extension && npm test`
Expected: FAIL — `result.stats.capped` is `undefined`, not `true`/`false`; all collected messages
get sent regardless of the (overridden) cap.

- [ ] **Step 3: Add the cap and guard the completion checkpoint**

In `extension/modules/sync/scanner.js`, find:

```js
  const stats = {
    total: allMessageIds.size,
    processed: 0,
    skipped: 0,
    blocked: 0,
    orders_created: 0,
    orders_cancelled: 0,
    errors: 0,
  };
```

Replace with:

```js
  const stats = {
    total: allMessageIds.size,
    processed: 0,
    skipped: 0,
    blocked: 0,
    orders_created: 0,
    orders_cancelled: 0,
    errors: 0,
    capped: false,
  };
```

Next, find:

```js
  for (const messageId of allMessageIds) {
    try {
      // Get message metadata
      const message = await getMessageMetadata(await getValidToken(), messageId);
```

Replace with:

```js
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

    try {
      // Get message metadata
      const message = await getMessageMetadata(await getValidToken(), messageId);
```

Finally, find:

```js
  // Update scan state
  const now = Date.now();
  await updateLastScanState(now, now, window_days);

  const duration = ((Date.now() - startTime) / 1000).toFixed(1);
```

Replace with:

```js
  // Update scan state — but only when this cycle actually reached the end
  // of the candidate set. If it was capped, advancing the cursor to "now"
  // would incorrectly mark content that hasn't been body-fetched yet as
  // fully scanned.
  if (!stats.capped) {
    const now = Date.now();
    await updateLastScanState(now, now, window_days);
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(1);
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all four new tests pass, full suite still green.

- [ ] **Step 5: Commit**

```bash
git add extension/modules/sync/scanner.js extension/tests/unit/scanner.test.js
git commit -m "feat: cap body-fetch work per scan cycle and report stats.capped

A large backlog now spreads body-fetch + backend extraction across
multiple scan cycles instead of one long burst. The recurring
incremental cursor only advances to 'now' when a cycle actually
finishes the candidate set, not when it was capped partway through."
```

---

### Task 8: Keep making backfill progress regardless of which trigger fires

**Files:**
- Modify: `extension/modules/sync/refresh.js`
- Create: `extension/tests/unit/refresh.test.js`
- Modify: `extension/tests/unit/run-unit-tests.js` (`testFiles` list)

**Interfaces:**
- Consumes: `getBackfillComplete()` / `setBackfillComplete()` (Task 3), `result.stats.capped`
  (Task 7).
- Produces: `triggerScan()` now scans with `SCAN_WINDOWS.FULL` instead of the caller's requested
  window whenever a backfill is still in progress, and flips `backfillComplete` to `true` once
  a full-window cycle finishes uncapped.

- [ ] **Step 1: Write the failing test**

Create `extension/tests/unit/refresh.test.js`:

```js
/**
 * Refresh/Trigger Logic Tests
 *
 * refresh.js is loaded via the sandbox like scanner.js. scanPurchases(),
 * getBackfillComplete(), and setBackfillComplete() are mocked per test via
 * the `overrides` parameter since they live in other modules.
 */

describe('Refresh - triggerScan backfill window override', () => {
  it('uses the FULL window when backfill is not yet complete, even for a periodic trigger', async () => {
    let scanPurchasesCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => {},
      scanPurchases: async (opts) => {
        scanPurchasesCalledWith = opts;
        return { success: true, stats: { capped: false } };
      },
    });

    // PERIODIC window is 3 days; backfill-in-progress should override it to FULL (60).
    await refresh.triggerScan(3, 'periodic');

    assertEqual(scanPurchasesCalledWith.window_days, 60,
      'Overrides the periodic 3-day window with the full 60-day backfill window');
  });

  it('uses the caller-requested window once backfill is complete', async () => {
    let scanPurchasesCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => true,
      setBackfillComplete: async () => {},
      scanPurchases: async (opts) => {
        scanPurchasesCalledWith = opts;
        return { success: true, stats: { capped: false } };
      },
    });

    await refresh.triggerScan(3, 'periodic');

    assertEqual(scanPurchasesCalledWith.window_days, 3,
      'Uses the normal periodic window once backfill is complete');
  });

  it('marks backfill complete after a full-window cycle finishes uncapped', async () => {
    let setCompleteCalledWith = null;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async (value) => { setCompleteCalledWith = value; },
      scanPurchases: async () => ({ success: true, stats: { capped: false } }),
    });

    await refresh.triggerScan(3, 'periodic');

    assertEqual(setCompleteCalledWith, true, 'Flips backfillComplete to true');
  });

  it('does not mark backfill complete when the cycle was capped', async () => {
    let setCompleteCalled = false;
    const refresh = loadModuleFunctions('modules/sync/refresh.js', {
      getBackfillComplete: async () => false,
      setBackfillComplete: async () => { setCompleteCalled = true; },
      scanPurchases: async () => ({ success: true, stats: { capped: true } }),
    });

    await refresh.triggerScan(3, 'periodic');

    assert(!setCompleteCalled, 'Does not flip backfillComplete while still capped');
  });
});
```

- [ ] **Step 2: Register the test file and run to verify it fails**

In `extension/tests/unit/run-unit-tests.js`, add `'refresh.test.js'` to `testFiles` (after
`'store.test.js'`):

```js
  const testFiles = [
    'config.test.js',
    'store.test.js',
    'refresh.test.js',
    'filter.test.js',
    'classifier.test.js',
    'extractor.test.js',
    'evidence.test.js',
    'lifecycle.test.js',
    'resolution.test.js',
    'scanner.test.js',
  ];
```

Run: `cd extension && npm test`
Expected: FAIL — `refresh.getBackfillComplete is not defined` / `scanPurchasesCalledWith.window_days`
is `3` not `60` (today's `triggerScan` has no override logic at all).

- [ ] **Step 3: Add the shared baseContext stubs the sandbox needs for `refresh.js`**

`refresh.js` isn't loaded by the sandbox today, so `scanPurchases`, `getBackfillComplete`, and
`setBackfillComplete` need default stubs in `initSharedContext()` (each test above overrides
them anyway, but the shared context must define them so loading `refresh.js` without overrides
doesn't throw in other, future tests). In `extension/tests/unit/run-unit-tests.js`, find:

```js
  baseContext.deduplicateStoredOrders = async () => ({ merged: 0 });
  baseContext.broadcastScanProgress = () => {};
```

Replace with:

```js
  baseContext.deduplicateStoredOrders = async () => ({ merged: 0 });
  baseContext.broadcastScanProgress = () => {};
  // Stubs for refresh.js dependencies (scanPurchases lives in scanner.js;
  // getBackfillComplete/setBackfillComplete live in store.js).
  baseContext.scanPurchases = async () => ({ success: true, stats: { capped: false } });
  baseContext.getBackfillComplete = async () => false;
  baseContext.setBackfillComplete = async () => {};
```

- [ ] **Step 4: Implement the override in `triggerScan()`**

In `extension/modules/sync/refresh.js`, find:

```js
async function triggerScan(window_days, trigger) {
  // Wait for any pending pipeline reset (e.g., extension reload clears stale data)
  if (typeof pipelineResetComplete !== 'undefined') {
    await pipelineResetComplete;
  }

  if (refreshState.scanInProgress) {
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SKIPPED', 'already in progress');
    return null;
  }

  refreshState.scanInProgress = true;
  refreshState.lastScanStart = Date.now();

  console.log(REFRESH_LOG_PREFIX, 'SCAN_TRIGGER', trigger, `window=${window_days}d`);

  try {
    const result = await scanPurchases({
      window_days,
      incremental: true, // Always incremental — processed email IDs prevent duplicate work
      skipPersistence: true, // Don't save to backend DB — sidebar reads from IndexedDB
    });

    refreshState.lastScanEnd = Date.now();
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SUCCESS', trigger, result.stats);
```

Replace with:

```js
async function triggerScan(window_days, trigger) {
  // Wait for any pending pipeline reset (e.g., extension reload clears stale data)
  if (typeof pipelineResetComplete !== 'undefined') {
    await pipelineResetComplete;
  }

  if (refreshState.scanInProgress) {
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SKIPPED', 'already in progress');
    return null;
  }

  // Until the initial full-history backfill reaches the end of its window
  // uncapped, every trigger — regardless of its normal window — keeps
  // making backfill progress. Otherwise a capped backfill could get
  // stranded by the next trigger happening to be a small-window one
  // (e.g. the 3-day periodic alarm), which would never look far enough
  // back to finish it.
  const backfillComplete = await getBackfillComplete();
  const effective_window_days = backfillComplete ? window_days : SCAN_WINDOWS.FULL;

  refreshState.scanInProgress = true;
  refreshState.lastScanStart = Date.now();

  console.log(REFRESH_LOG_PREFIX, 'SCAN_TRIGGER', trigger, `window=${effective_window_days}d`);

  try {
    const result = await scanPurchases({
      window_days: effective_window_days,
      incremental: true, // Always incremental — processed email IDs prevent duplicate work
      skipPersistence: true, // Don't save to backend DB — sidebar reads from IndexedDB
    });

    if (effective_window_days === SCAN_WINDOWS.FULL && !result.stats.capped) {
      await setBackfillComplete(true);
    }

    refreshState.lastScanEnd = Date.now();
    console.log(REFRESH_LOG_PREFIX, 'SCAN_SUCCESS', trigger, result.stats);
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd extension && npm test`
Expected: PASS — all four `refresh.test.js` assertions pass, full suite still green.

- [ ] **Step 6: Commit**

```bash
git add extension/modules/sync/refresh.js extension/tests/unit/refresh.test.js extension/tests/unit/run-unit-tests.js
git commit -m "feat: keep making backfill progress regardless of which trigger fires

Previously a capped 60-day backfill could get stranded if the next
trigger to fire was a small-window one (e.g. the 3-day periodic
alarm), since that query would never look far enough back. Now every
trigger uses the full window until a cycle finishes it uncapped."
```

---

## Final verification

- [ ] Run the full extension test suite one more time: `cd extension && npm test` — expect all
  suites green, including the eight new/modified ones above.
- [ ] Run `npm run build` in `extension/` to confirm the bundle still compiles cleanly with the
  modified `scanner.js`/`refresh.js`.
- [ ] Manually reload the extension (`chrome://extensions` → reload Reclaim) and trigger a scan
  against the same Gmail account used during the original investigation. Confirm in DevTools'
  Network tab that the request pattern no longer shows a degrading success rate, and that
  `chrome.storage.local` (via the service worker console:
  `chrome.storage.local.get('backfill_complete')`) eventually reports `true` after enough scan
  cycles complete.
