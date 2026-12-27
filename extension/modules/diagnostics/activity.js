/**
 * Activity record for the "Copy report" button (see report.js).
 *
 * Remembers recent scans, updates and problems, on this device only. Loaded by
 * the service worker, the sidebar and the popup.
 *
 * PRIVACY: a user pastes the report into a message to us, and an error can
 * quote an email. So nothing is copied from an error or a console message as
 * it is. Only what the lists and patterns below recognise is kept: numbers,
 * times, fixed words, and places in our own code. Keep it that way: add to the
 * lists, never pass text through.
 */

const ACTIVITY_LOG_KEY = 'activity_log';
const ACTIVITY_PANEL_KEY = 'activity_panel';
// One list per place, because the places can't take turns writing to one.
const ACTIVITY_PROBLEM_KEYS = {
  worker: 'activity_problems_worker',
  panel: 'activity_problems_panel',
  popup: 'activity_problems_popup',
};
const ACTIVITY_LOG_MAX = 30;
const ACTIVITY_PROBLEMS_MAX = 20;
const ACTIVITY_SAVE_DELAY_MS = 250;

const KNOWN_ERROR_NAMES = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError',
  'AbortError', 'DataCloneError', 'DataError', 'InvalidAccessError', 'InvalidStateError',
  'NetworkError', 'NotAllowedError', 'NotFoundError', 'NotSupportedError', 'OperationError',
  'QuotaExceededError', 'SecurityError', 'TimeoutError', 'UnknownError',
]);

// Only the matching part is kept, never what comes after it.
const KNOWN_ERROR_MESSAGES = [
  /Gmail API error: \d{3} \(\w{1,40}\)/,
  /Failed to extract email batch: \d{3}/,
  /Failed to get user info: \d{3}/,
  /API error: \d{3}/,
  /No auth token available/,
  /Token refresh failed mid-scan/,
  /Response origin validation failed/,
  /success=false/,
  /Order not found/,
  /Scan timed out/,
  /Rate limit exceeded/,
  // Chrome's own
  /Failed to fetch/,
  /OAuth2 not granted or revoked/,
  /The user did not approve access/,
  /The user is not signed in/,
  /Authorization page could not be loaded/,
  /Extension context invalidated/,
  /Could not establish connection/,
  /The message port closed before a response was received/,
  /quota exceeded/i,
];

// ============================================================
// WHAT MAY BE KEPT
// ============================================================

const matchOrBlank = (value, pattern) =>
  (typeof value === 'string' && value.match(pattern)?.[0]) || '';

function knownMessage(text) {
  for (const pattern of KNOWN_ERROR_MESSAGES) {
    const known = matchOrBlank(text, pattern);
    if (known) return known;
  }
  return '';
}

/**
 * Keep only the recognised parts of an error or problem. Used both before
 * saving and before showing, so that neither relies on the other.
 */
function keepKnownParts(problem) {
  return {
    module: matchOrBlank(problem?.module, /^[A-Z][A-Za-z]{1,20}$/),
    code: matchOrBlank(problem?.code, /^[A-Z]+(_[A-Z]+)+$/),
    name: KNOWN_ERROR_NAMES.has(problem?.name) ? problem.name : '',
    message: knownMessage(problem?.message),
    where: matchOrBlank(problem?.where, /^[\w-]{1,60}\.js:\d{1,6}$/),
    from: matchOrBlank(problem?.from, /^[\w-]{1,60}\.js:\d{1,6}$/),
  };
}

/** The first place in our own code in a stack trace, such as "scanner.js:957". */
function codeLocation(stack) {
  const places = typeof stack === 'string'
    ? stack.matchAll(/chrome-extension:\/\/[a-p]{32}\/(?:[\w-]+\/)*([\w-]+\.js):(\d+)/g)
    : [];
  for (const [, file, line] of places) {
    if (file !== 'activity.js') return `${file}:${line}`;
  }
  return '';
}

/** What is known about an error, for example why a scan failed. */
function describeError(error) {
  return keepKnownParts(typeof error === 'string'
    ? { name: matchOrBlank(error, /^\w{1,40}(?=:)/), message: error }
    : { name: error?.name, message: error?.message, from: codeLocation(error?.stack) });
}

/** @param {Array} args - what was passed to console.error() or console.warn() */
function describeProblem(args, stack) {
  const module = matchOrBlank(args[0], /^\[ReturnWatch:\w+\]$/).slice('[ReturnWatch:'.length, -1);
  const found = { module, code: module && args[1], where: codeLocation(stack) };
  for (const arg of args) {
    const { name, message, from } = describeError(arg);
    found.name ||= name;
    found.message ||= message;
    found.from ||= from;
  }
  return keepKnownParts(found);
}

// ============================================================
// SCANS AND UPDATES (service worker only)
// ============================================================

let activitySaved = Promise.resolve();

/** Changes wait for each other. A failure is ignored: it must not stop a scan. */
function updateActivityLog(change) {
  activitySaved = activitySaved.then(async () => {
    const stored = await chrome.storage.local.get(ACTIVITY_LOG_KEY);
    const log = change(stored[ACTIVITY_LOG_KEY] || []);
    await chrome.storage.local.set({ [ACTIVITY_LOG_KEY]: log.slice(0, ACTIVITY_LOG_MAX) });
  }).catch(() => {});
  return activitySaved;
}

/** @param {{at: number, trigger: string, window_days: number}} scan */
function recordScanStart(scan) {
  return updateActivityLog((log) => [scan, ...log]);
}

/**
 * @param {number} at - when the scan started
 * @param {{result?: ScanResult, error?: Error}} outcome
 */
function recordScanEnd(at, { result, error }) {
  const outcome = error
    ? { failed: describeError(error) }
    : { seconds: result.duration_seconds, stats: result.stats };
  return updateActivityLog((log) =>
    log.map((entry) => (entry.at === at && entry.trigger ? { ...entry, ...outcome } : entry)));
}

/** @param {'install'|'update'} reason */
function recordVersion(reason, version) {
  return updateActivityLog((log) => [{ at: Date.now(), reason, version }, ...log]);
}

// ============================================================
// PROBLEMS
// ============================================================

let unsavedProblems = [];
let problemsSaved = Promise.resolve();
let saveProblemsTimer = null;

function recordProblem(place, args, stack) {
  unsavedProblems.push({ place, at: Date.now(), ...describeProblem(args, stack) });
  // One save for a burst of problems
  saveProblemsTimer ??= setTimeout(saveProblems, ACTIVITY_SAVE_DELAY_MS);
}

function saveProblems() {
  clearTimeout(saveProblemsTimer);
  saveProblemsTimer = null;
  const batch = unsavedProblems;
  unsavedProblems = [];
  problemsSaved = problemsSaved.then(async () => {
    for (const place of new Set(batch.map((problem) => problem.place))) {
      const key = ACTIVITY_PROBLEM_KEYS[place];
      const list = (await chrome.storage.local.get(key))[key] || [];
      for (const { place: from, at, ...parts } of batch) {
        if (from !== place) continue;
        const same = list.find((p) => Object.keys(parts).every((part) => p[part] === parts[part]));
        if (same) {
          same.count++;
          same.last_at = at;
        } else {
          list.push({ ...parts, count: 1, last_at: at });
        }
      }
      list.sort((a, b) => b.last_at - a.last_at);
      await chrome.storage.local.set({ [key]: list.slice(0, ACTIVITY_PROBLEMS_MAX) });
    }
  }).catch(() => {}); // Nowhere left to report it
  return problemsSaved;
}

/**
 * Record what goes wrong here from now on. The console still gets everything.
 *
 * @param {'worker'|'panel'|'popup'} place
 */
function watchForProblems(place) {
  for (const level of ['error', 'warn']) {
    const print = console[level];
    console[level] = (...args) => {
      print.apply(console, args);
      try {
        recordProblem(place, args, new Error().stack);
      } catch {
        // Must not break the code that reports an error
      }
    };
  }
  addEventListener('error', (event) => recordProblem(place, [event.error], event.error?.stack));
  addEventListener('unhandledrejection', (event) => recordProblem(place, [event.reason], event.reason?.stack));
}

// ============================================================
// WHAT THE PANEL SHOWS (sidebar only)
// ============================================================

/** @param {Object} shown - view, active, expired, returned, width, height */
async function recordPanel(shown) {
  try {
    await chrome.storage.local.set({ [ACTIVITY_PANEL_KEY]: { at: Date.now(), ...shown } });
  } catch {
    // For example after an update, until Gmail is reloaded
  }
}

/** Everything recorded, from a copy of chrome.storage.local. */
function pickActivity(storage) {
  return {
    log: storage[ACTIVITY_LOG_KEY] || [],
    panel: storage[ACTIVITY_PANEL_KEY] || null,
    problems: Object.entries(ACTIVITY_PROBLEM_KEYS)
      .flatMap(([place, key]) => (storage[key] || []).map((problem) => ({ ...problem, place }))),
  };
}
