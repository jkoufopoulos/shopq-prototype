/**
 * Reclaim Return Watch Extension Configuration
 *
 * SINGLE SOURCE OF TRUTH for all extension constants.
 * Import CONFIG instead of defining local constants.
 */

const VERSION = '1.0.0';

const CONFIG = {
  // --- API Endpoints (SINGLE SOURCE OF TRUTH) ---
  API_BASE_URL: 'https://reclaim-api-142227390702.us-central1.run.app',
  GMAIL_API_BASE: 'https://www.googleapis.com/gmail/v1/users/me',

  VERSION: VERSION,

  // --- Scan Settings ---
  MAX_EMAILS_PER_SCAN: 50,

  // --- Timing ---
  DIGEST_REFRESH_DEBOUNCE_MS: 5000,
  SIDEBAR_REFRESH_INTERVAL_MS: 60000,
  DATE_REFRESH_INTERVAL_MS: 60000,
  TOAST_DURATION_MS: 3000,
  TOAST_FADEOUT_MS: 300,

  // --- Thresholds ---
  EXPIRING_SOON_DAYS: 7,
  CRITICAL_DAYS: 3,
  THREAD_MATCH_WINDOW_DAYS: 30,

  // --- Scan Windows (days) ---
  SCAN_WINDOW_FULL: 60,
  SCAN_WINDOW_FOCUS: 7,
  SCAN_WINDOW_PERIODIC: 3,
  SCAN_WINDOW_MANUAL: 30,

  // --- Refresh ---
  FOCUS_THRESHOLD_MS: 10 * 60 * 1000,
  STALE_THRESHOLD_MS: 6 * 60 * 60 * 1000,
  PERIODIC_INTERVAL_MS: 45 * 60 * 1000,

  // --- Rate Limiting ---
  MESSAGE_RATE_LIMIT_MAX: 100,
  MESSAGE_RATE_LIMIT_WINDOW_MS: 1000,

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
  // How often the backfill alarm re-fires while a backfill is in progress.
  // Chrome enforces a 1-minute minimum on repeating alarms (this project's
  // minimum_chrome_version: 116 already assumes that floor), so 1 minute is
  // the fastest safe cadence, not an arbitrary choice.
  BACKFILL_ALARM_INTERVAL_MS: 60 * 1000,

  // --- Token ---
  TOKEN_VALIDATION_INTERVAL_MS: 5 * 60 * 1000,
  TOKEN_MIN_LIFETIME_SECONDS: 300,

  // --- Enrichment ---
  MAX_LLM_CONTEXT_CHARS: 1000,

  // --- Batch Processing ---
  BATCH_CHUNK_SIZE: 10,

  // --- Storage Keys ---
  KEYS: {
    USER_ID: 'reclaim_user_id',
    RETURNS: 'reclaim_returns',
    SETTINGS: 'reclaim_settings',
    LABEL_CACHE: 'reclaim_label_cache',
    ENCRYPTION_KEY: 'encryption_key_material',
  },

  VERBOSE_LOGGING: false,
};

// Allow webpack to import CONFIG as a module (ignored by importScripts/script tags)
if (typeof module !== 'undefined') module.exports = CONFIG;
