/**
 * Shared Utility Functions for Reclaim Return Watch
 */

/**
 * Extract domain from email address
 * @param {string} email - Email address
 * @returns {string} Domain name
 */
function extractDomain(email) {
  const match = email.match(/@([^>]+)>?$/);
  return match ? match[1].toLowerCase() : email.toLowerCase();
}

/**
 * Get today's date as YYYY-MM-DD (local timezone).
 * Uses local timezone so 11pm local = "today", not tomorrow (UTC).
 * @returns {string} Today's date
 */
function getToday() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// A deadline is a calendar date: "Jan 15" means all of Jan 15, wherever the
// user is. Some date strings carry a time (from the backend) and some don't
// (typed by the user). new Date('2026-01-15') is midnight UTC, which is still
// Jan 14 in the US, so the helpers below only ever look at the date part.

/**
 * Whole calendar days between two dates.
 * @param {string} startDate - ISO date, with or without a time
 * @param {string} endDate - ISO date, with or without a time
 * @returns {number} Negative if endDate is before startDate
 */
function daysBetween(startDate, endDate) {
  const start = new Date(startDate.split('T')[0] + 'T00:00:00Z');
  const end = new Date(endDate.split('T')[0] + 'T00:00:00Z');
  return Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
}

/**
 * Days left until a deadline: 0 on the last day, negative once it has passed.
 * @param {string|null|undefined} dateStr - ISO date, with or without a time
 * @returns {number|null} null if there is no date
 */
function getDaysUntil(dateStr) {
  return dateStr ? daysBetween(getToday(), dateStr) : null;
}

/**
 * Turn a date string into a Date for display.
 * @param {string} dateStr - ISO date, with or without a time
 * @returns {Date} Midnight local time on that calendar date
 */
function parseCalendarDate(dateStr) {
  const [year, month, day] = dateStr.split('T')[0].split('-').map(Number);
  return new Date(year, month - 1, day);
}

/**
 * Bring an open Gmail tab to the front, or open one.
 */
async function openGmail() {
  const [tab] = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: 'https://mail.google.com/' });
  }
}

/**
 * Redact sensitive strings for safe logging.
 */
function redactForLog(value) {
  if (!value) return '(empty)';
  try {
    const preview = value.slice(0, 8);
    return `${preview}…`;
  } catch {
    return '(unloggable)';
  }
}

/**
 * Sleep for specified milliseconds
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Conditional console logging for verbose debug output
 */
function logVerbose(...args) {
  if (typeof CONFIG !== 'undefined' && CONFIG.VERBOSE_LOGGING) {
    console.log(...args);
  }
}

/**
 * What to tell the user if a scan could not check every email. Without this, a
 * short or empty list reads as "that's everything".
 *
 * @param {Object} stats - see scanPurchases() in scanner.js
 * @returns {string|null} null if every email was checked
 */
function describeIncompleteScan({ awaiting_retry, paused_until, daily_limit_reached }) {
  if (paused_until) {
    const time = new Date(paused_until)
      .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return daily_limit_reached
      ? `Reclaim has checked as many emails as it can today. It will check the rest after ${time}.`
      : `Some emails couldn't be checked. Reclaim will try them again after ${time}.`;
  }
  return awaiting_retry > 0
    ? "Some emails couldn't be checked. Reclaim will try them again automatically."
    : null;
}

// Allow webpack to import these as a module (ignored by importScripts/script tags)
if (typeof module !== 'undefined') module.exports = { getDaysUntil };
