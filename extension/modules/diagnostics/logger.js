/**
 * Diagnostics Logger
 *
 * Backs the RUN_DIAGNOSTICS / GET_DIAGNOSTIC_SUMMARY message handlers in
 * background.js — manual debug entry points, not called from the pipeline.
 */

const LOGGER_PREFIX = '[ReturnWatch]';

const LOG_LEVEL = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

// Current log level — only read by getDiagnosticSummary() below.
let currentLogLevel = LOG_LEVEL.INFO;

/**
 * Get diagnostic summary of current state.
 *
 * @returns {Promise<Object>}
 */
async function getDiagnosticSummary() {
  const storageStats = await getStorageStats();
  const refreshState = getRefreshState();

  return {
    timestamp: new Date().toISOString(),
    storage: storageStats,
    refresh: refreshState,
    logLevel: Object.keys(LOG_LEVEL).find(k => LOG_LEVEL[k] === currentLogLevel),
  };
}

/**
 * Run storage tests and log results.
 */
async function runDiagnostics() {
  console.log(LOGGER_PREFIX, '='.repeat(60));
  console.log(LOGGER_PREFIX, 'RUNNING DIAGNOSTICS');
  console.log(LOGGER_PREFIX, '='.repeat(60));

  try {
    // Check storage health
    const stats = await getStorageStats();
    console.log(LOGGER_PREFIX, 'Storage stats:', stats);

    // Check refresh state
    const refreshState = getRefreshState();
    console.log(LOGGER_PREFIX, 'Refresh state:', refreshState);

    // Check merchant rules
    const rules = await getAllMerchantRules();
    console.log(LOGGER_PREFIX, 'Merchant rules:', Object.keys(rules).length, 'rules configured');

    console.log(LOGGER_PREFIX, '='.repeat(60));
    console.log(LOGGER_PREFIX, 'DIAGNOSTICS COMPLETE');
    console.log(LOGGER_PREFIX, '='.repeat(60));

    return { success: true };
  } catch (error) {
    console.error(LOGGER_PREFIX, 'DIAGNOSTICS FAILED:', error);
    return { success: false, error: error.message };
  }
}
