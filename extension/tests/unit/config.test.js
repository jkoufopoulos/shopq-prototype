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
