/**
 * Config Constants Tests
 *
 * config.js is a plain CommonJS module (exports CONFIG), so it can be
 * required directly in Node — no sandbox needed.
 */

const CONFIG = require('../../modules/shared/config.js');

describe('Config - Gmail retry/backoff constants', () => {
  it('has a base retry delay of exactly 1000ms (Gmail API guidance)', () => {
    assertEqual(CONFIG.GMAIL_RETRY_BASE_MS, 1000, 'Base delay is exactly 1000ms');
  });

  it('has a max retry delay of exactly 16000ms', () => {
    assertEqual(CONFIG.GMAIL_RETRY_MAX_MS, 16000, 'Max delay is exactly 16000ms');
  });

  it('has a max attempt count of exactly 5', () => {
    assertEqual(CONFIG.GMAIL_RETRY_MAX_ATTEMPTS, 5, 'Max attempts is exactly 5');
  });
});

describe('Config - Scan cap constants', () => {
  it('has a per-cycle message cap of exactly 150', () => {
    assertEqual(CONFIG.MAX_MESSAGES_PER_SCAN_CYCLE, 150, 'Per-cycle message cap is exactly 150');
  });
});
