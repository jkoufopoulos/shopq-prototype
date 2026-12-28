/**
 * Unit Test Runner for Reclaim Return Watch
 *
 * Runs pure function tests in Node.js without Chrome APIs.
 *
 * Usage: node tests/unit/run-unit-tests.js
 */

const fs = require('fs');
const path = require('path');
const { loadModuleFunctions } = require('./load-module.js');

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
function it(name, fn, timeoutMs = ASYNC_TEST_TIMEOUT_MS) {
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
        () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
        timeoutMs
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
    'similar-orders.test.js',
    'realistic-emails.test.js',
    'clothes.test.js',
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
