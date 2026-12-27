/**
 * Unit Test Runner for Reclaim Return Watch
 *
 * Runs pure function tests in Node.js without Chrome APIs.
 *
 * Usage: node tests/unit/run-unit-tests.js
 */

const fs = require('fs');
const path = require('path');

// Test state
let totalPassed = 0;
let totalFailed = 0;
let currentSuite = '';
// Promises returned by async `it()` callbacks — awaited before the summary prints,
// since require()'ing a test file only runs it synchronously up to the first await.
const pendingTests = [];
// Guards against a hung async test silently stalling the whole suite with
// no diagnostic — a race against this timeout fails loudly with the test
// name instead.
const ASYNC_TEST_TIMEOUT_MS = 5000;

// Console colors
const colors = {
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  reset: '\x1b[0m',
  bold: '\x1b[1m',
};

/**
 * Assert helper for tests
 */
function assert(condition, message) {
  if (condition) {
    console.log(`  ${colors.green}✓${colors.reset} ${message}`);
    totalPassed++;
    return true;
  } else {
    console.log(`  ${colors.red}✗${colors.reset} ${message}`);
    totalFailed++;
    return false;
  }
}

/**
 * Assert equality helper
 */
function assertEqual(actual, expected, message) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (!pass) {
    console.log(`    Expected: ${JSON.stringify(expected)}`);
    console.log(`    Actual:   ${JSON.stringify(actual)}`);
  }
  return assert(pass, message);
}

/**
 * Define a test suite
 */
function describe(name, fn) {
  console.log(`\n${colors.blue}${colors.bold}${name}${colors.reset}`);
  currentSuite = name;
  fn();
}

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
    const timeout = new Promise((_, reject) => {
      setTimeout(
        () => reject(new Error(`Timed out after ${ASYNC_TEST_TIMEOUT_MS}ms`)),
        ASYNC_TEST_TIMEOUT_MS
      );
    });

    pendingTests.push(
      Promise.race([result, timeout]).catch(error => {
        console.log(`  ${colors.red}✗${colors.reset} ${name}`);
        console.log(`    ${colors.red}Error: ${error.message}${colors.reset}`);
        totalFailed++;
      })
    );
  }
}

/**
 * Load a module file and execute it in a sandbox
 * Returns the global scope with all defined functions
 */
function loadModule(modulePath) {
  const absolutePath = path.resolve(__dirname, '../../', modulePath);
  const code = fs.readFileSync(absolutePath, 'utf-8');

  // Create a sandbox with common globals
  const sandbox = {
    console: console,
    Date: Date,
    Math: Math,
    JSON: JSON,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isNaN: isNaN,
    String: String,
    Number: Number,
    Array: Array,
    Object: Object,
    RegExp: RegExp,
    Error: Error,
    Promise: Promise,
    Set: Set,
    Map: Map,
    // Mock chrome API (returns empty for storage calls)
    chrome: {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        }
      }
    },
  };

  // Execute the module code
  const fn = new Function(...Object.keys(sandbox), code);
  fn(...Object.values(sandbox));

  // Return the sandbox which now has the module's functions
  return sandbox;
}

/**
 * Shared context with constants and utilities loaded from schema.js and linker.js
 * This is populated once and reused by all module loads
 */
let sharedContext = null;

/**
 * Initialize shared context with constants and shared functions
 */
function initSharedContext() {
  if (sharedContext) return sharedContext;

  // Base context with globals
  const baseContext = {
    console,
    Date,
    Math,
    JSON,
    parseInt,
    parseFloat,
    isNaN,
    String,
    Number,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    Infinity,
    setTimeout,
    encodeURIComponent,
    decodeURIComponent,
    escape,
    atob: (str) => Buffer.from(str, 'base64').toString('binary'),
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    fetch: async () => ({ ok: false }),
    chrome: {
      storage: {
        // crypto.js's getEncryptionKey() persists key material here.
        local: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      alarms: { create: () => {}, clear: () => {}, get: async () => null },
      tabs: { get: async () => ({}), sendMessage: async () => {} },
      runtime: { id: 'test-extension-id' },
    },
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
      RETRY_BASE_MS: 30 * 60 * 1000,
      RETRY_MAX_ATTEMPTS: 10,
      MAX_FAILED_CHUNKS_IN_A_ROW: 2,
      // Scan window/refresh-timing constants refresh.js reads at load time
      // (mirrors modules/shared/config.js).
      SCAN_WINDOW_FULL: 60,
      SCAN_WINDOW_FOCUS: 7,
      SCAN_WINDOW_PERIODIC: 3,
      SCAN_WINDOW_MANUAL: 30,
      FOCUS_THRESHOLD_MS: 10 * 60 * 1000,
      STALE_THRESHOLD_MS: 6 * 60 * 60 * 1000,
      PERIODIC_INTERVAL_MS: 45 * 60 * 1000,
    },
  };

  // Load utils.js to get shared helpers (getToday, etc.)
  const utilsPath = path.resolve(__dirname, '../../modules/shared/utils.js');
  const utilsCode = fs.readFileSync(utilsPath, 'utf-8');
  const utilsWrapped = `
    ${utilsCode}
    return { getToday, daysBetween, getDaysUntil, parseCalendarDate, extractDomain, redactForLog, sleep, logVerbose };
  `;
  const utilsFn = new Function(...Object.keys(baseContext), utilsWrapped);
  const utilsExports = utilsFn(...Object.values(baseContext));
  Object.assign(baseContext, utilsExports);

  // Load schema.js to get constants
  const schemaPath = path.resolve(__dirname, '../../modules/storage/schema.js');
  const schemaCode = fs.readFileSync(schemaPath, 'utf-8');
  const schemaWrapped = `
    ${schemaCode}
    return { STORAGE_KEYS, ORDER_STATUS, DEADLINE_CONFIDENCE, EMAIL_TYPE, generateOrderKey: hashOrderKey, createOrder, createOrderEmail };
  `;
  const schemaFn = new Function(...Object.keys(baseContext), schemaWrapped);
  const schemaExports = schemaFn(...Object.values(baseContext));

  // Add schema exports to context
  Object.assign(baseContext, schemaExports);

  // Load the generated merchant return-window defaults (DEFAULT_RETURN_WINDOWS,
  // DEFAULT_RETURN_WINDOW_FALLBACK) -- lifecycle.js reads these as globals
  // (normally supplied by importScripts loading this file first in
  // background.js), not as an explicit import, since this is a plain
  // service-worker script, not a module.
  const returnWindowsPath = path.resolve(
    __dirname,
    '../../modules/pipeline/default-return-windows.generated.js'
  );
  const returnWindowsCode = fs.readFileSync(returnWindowsPath, 'utf-8');
  const returnWindowsWrapped = `
    ${returnWindowsCode}
    return { DEFAULT_RETURN_WINDOWS, DEFAULT_RETURN_WINDOW_FALLBACK };
  `;
  const returnWindowsFn = new Function(...Object.keys(baseContext), returnWindowsWrapped);
  const returnWindowsExports = returnWindowsFn(...Object.values(baseContext));
  Object.assign(baseContext, returnWindowsExports);

  // Load linker.js to get extractOrderId and extractTrackingNumber
  const linkerPath = path.resolve(__dirname, '../../modules/pipeline/linker.js');
  const linkerCode = fs.readFileSync(linkerPath, 'utf-8');
  const linkerWrapped = `
    ${linkerCode}
    return { extractOrderId, extractTrackingNumber, extractPrimaryKeys };
  `;
  const linkerFn = new Function(...Object.keys(baseContext), linkerWrapped);
  const linkerExports = linkerFn(...Object.values(baseContext));

  // Add linker exports to context
  Object.assign(baseContext, linkerExports);

  // Stub for computeNormalizedMerchant (defined in store.js, used by resolution.js + scanner.js).
  baseContext.computeNormalizedMerchant = function(order) {
    if (order.normalized_merchant) return order.normalized_merchant;
    let domain = (order.merchant_domain || '').toLowerCase().trim();
    domain = domain.replace(/^(www\.|shop\.|store\.|mail\.|email\.|orders?\.)/, '');
    return domain || (order.merchant_display_name || '').toLowerCase().replace(/[^a-z0-9]/g, '') || null;
  };

  // Stubs for scanner.js dependencies (only needed for module loading, not for pure function tests)
  // Note: no `refreshState` stub here — scanner.js only ever does
  // `typeof refreshState !== 'undefined'`, which safely evaluates to false
  // when the identifier isn't declared at all, same as the old `{ gmailTabId: null }`
  // stub. A stub value would collide with refresh.js's own top-level
  // `const refreshState = {...}` declaration (both become same-named
  // bindings in the sandboxed function), throwing a SyntaxError when
  // refresh.js is loaded.
  baseContext.filterEmail = () => ({ blocked: false });
  baseContext.getAuthToken = async () => null;
  baseContext.getAuthenticatedUserId = async () => 'test-user';
  baseContext.getLastScanState = async () => ({ epoch_ms: 0, internal_date_ms: 0, window_days: 14 });
  // lifecycle.js reads this from store.js in the real extension (loaded via
  // importScripts); default stub says "no user override" -- tests that need
  // a specific user-set window pass their own override via loadModuleFunctions.
  baseContext.getMerchantRule = async () => null;
  baseContext.isEmailProcessed = async () => false;
  baseContext.markEmailProcessed = async () => {};
  baseContext.getRetryQueue = async () => ({});
  baseContext.addToRetryQueue = async () => {};
  baseContext.getScanPausedUntil = async () => 0;
  baseContext.setScanPausedUntil = async () => {};
  baseContext.upsertOrder = async (o) => o;
  baseContext.cancelOrderByOrderId = async () => null;
  baseContext.processEmailBatch = async () => ({ success: false });
  baseContext.updateLastScanState = async () => {};
  baseContext.beginResolutionStats = () => {};
  baseContext.endResolutionStats = () => {};
  baseContext.getResolutionStats = () => null;
  baseContext.deduplicateStoredOrders = async () => ({ merged: 0 });
  baseContext.broadcastScanProgress = () => {};
  // Stubs for refresh.js dependencies (scanPurchases lives in scanner.js;
  // getBackfillComplete/setBackfillComplete live in store.js).
  baseContext.scanPurchases = async () => ({ success: true, stats: { capped: false } });
  baseContext.getBackfillComplete = async () => false;
  baseContext.setBackfillComplete = async () => {};
  // From activity.js, which records what the "Copy report" button copies.
  baseContext.recordScanStart = async () => {};
  baseContext.recordScanEnd = async () => {};

  sharedContext = baseContext;
  return sharedContext;
}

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

  // Load crypto.js fresh against the merged context (not baked into the memoized
  // shared context) — it depends on chrome.storage.local, which varies per-test
  // via `overrides`. Binding it once at shared-context-init time would freeze its
  // `chrome` reference to the default no-op stub regardless of per-test overrides.
  const cryptoPath = path.resolve(__dirname, '../../modules/storage/crypto.js');
  const cryptoCode = fs.readFileSync(cryptoPath, 'utf-8');
  const cryptoWrapped = `
    ${cryptoCode}
    return { encryptOrder, decryptOrder, encryptOrderEmail, decryptOrderEmail };
  `;
  const cryptoFn = new Function(...Object.keys(context), cryptoWrapped);
  Object.assign(context, cryptoFn(...Object.values(context)));

  // Build wrapper that captures defined functions
  const wrappedCode = `
    ${code}
    return {
      ${extractFunctionNames(code).join(',\n      ')}
    };
  `;

  try {
    const fn = new Function(...Object.keys(context), wrappedCode);
    return fn(...Object.values(context));
  } catch (error) {
    console.error(`Error loading ${modulePath}: ${error.message}`);
    return {};
  }
}

/**
 * Extract function names from code
 */
function extractFunctionNames(code) {
  const functionPattern = /(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
  const names = [];
  let match;
  while ((match = functionPattern.exec(code)) !== null) {
    names.push(match[1]);
  }
  return [...new Set(names)];
}

// Make helpers available globally for test files
global.assert = assert;
global.assertEqual = assertEqual;
global.describe = describe;
global.it = it;
global.loadModuleFunctions = loadModuleFunctions;
global.colors = colors;

/**
 * Run all unit tests
 */
async function runAllTests() {
  console.log(`${colors.bold}╔══════════════════════════════════════════╗${colors.reset}`);
  console.log(`${colors.bold}║   Reclaim Return Watch - Unit Tests        ║${colors.reset}`);
  console.log(`${colors.bold}╚══════════════════════════════════════════╝${colors.reset}`);

  const testFiles = [
    'config.test.js',
    'crypto.test.js',
    'store.test.js',
    'refresh.test.js',
    'filter.test.js',
    'classifier.test.js',
    'extractor.test.js',
    'evidence.test.js',
    'lifecycle.test.js',
    'resolution.test.js',
    'scanner.test.js',
    'email-loss.test.js',
    'cancelled-mail.test.js',
    'older-orders.test.js',
    'realistic-emails.test.js',
    'reminders.test.js',
    'dates.test.js',
    'report.test.js',
  ];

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
  console.log(`\n${colors.bold}═══════════════════════════════════════════${colors.reset}`);
  console.log(`${colors.bold}SUMMARY${colors.reset}`);
  console.log(`${colors.bold}═══════════════════════════════════════════${colors.reset}`);
  console.log(`  ${colors.green}Passed: ${totalPassed}${colors.reset}`);
  console.log(`  ${colors.red}Failed: ${totalFailed}${colors.reset}`);
  console.log(`  Total:  ${totalPassed + totalFailed}`);
  console.log(`${colors.bold}═══════════════════════════════════════════${colors.reset}`);

  // Exit with error code if tests failed
  process.exit(totalFailed > 0 ? 1 : 0);
}

// Run tests
runAllTests();
