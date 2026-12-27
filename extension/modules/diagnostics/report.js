/**
 * The report behind the popup's "Copy report" button.
 *
 * Says what Reclaim did and what went wrong, so that a problem can be found
 * without screenshots. The popup builds it from storage, so it works even if
 * the service worker or the sidebar doesn't.
 *
 * PRIVACY: every value goes through one of the helpers below, which let only
 * numbers, times and fixed words through. Nothing leaves the device unless the
 * user pastes it somewhere.
 */

const REPORT_TRIGGERS = {
  gmail_load: 'Gmail opened',
  tab_focus: 'switched to Gmail',
  periodic: 'every 45 minutes',
  backfill: 'catching up',
  manual: 'refresh button',
};
const REPORT_VIEWS = {
  orders: 'orders',
  empty: 'no orders',
  error: 'an error message',
  scanning: 'the first scan',
  loading: 'the loading message',
};
const REPORT_WORKER_TIMEOUT_MS = 3000;

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const reportNumber = (value) => (isNumber(value) ? String(Math.round(value)) : '?');
const reportCount = (value, word) => `${reportNumber(value)} ${word}${value === 1 ? '' : 's'}`;
const reportWord = (words, value) => (Object.hasOwn(words, value) ? words[value] : 'unknown');

function reportTime(ms) {
  if (!isNumber(ms) || Number.isNaN(new Date(ms).getTime())) return 'unknown time';
  return new Date(ms).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
}

function reportTimeZone(ms) {
  const minutes = -new Date(ms).getTimezoneOffset();
  const hours = Math.abs(minutes) / 60;
  return `UTC${minutes < 0 ? '-' : '+'}${hours}`;
}

/** @param {Object} problem - see keepKnownParts() */
function reportProblem(problem) {
  const { module, code, name, message, where, from } = keepKnownParts(problem);
  const text = [
    [module, code].filter(Boolean).join(' '),
    [name, message].filter(Boolean).join(': '),
  ].filter(Boolean).join(', ');
  const places = [where && `at ${where}`, from && from !== where && `from ${from}`];
  return [text || 'unknown error', ...places].filter(Boolean).join(' ');
}

function reportActivity(entry, isScanRunning) {
  if (entry.version) {
    const version = /^[\d.]{1,20}$/.test(entry.version) ? entry.version : '?';
    return `${entry.reason === 'install' ? 'installed' : 'updated to'} ${version}`;
  }

  const scan = `scan (${reportWord(REPORT_TRIGGERS, entry.trigger)}), ${reportNumber(entry.window_days)} days`;
  if (entry.failed) {
    const reason = typeof entry.failed === 'object' ? entry.failed : { message: entry.failed };
    return `${scan}: failed, ${reportProblem(reason)}`;
  }
  if (!entry.stats) return `${scan}: ${isScanRunning ? 'still running' : 'did not finish'}`;

  const { total, processed, orders_created, errors, capped, paused_until, daily_limit_reached } = entry.stats;
  return [
    `${scan}, ${reportNumber(entry.seconds)} s: ${reportCount(total, 'email')} found`,
    `${reportNumber(processed)} checked`,
    reportCount(orders_created, 'order'),
    errors > 0 && `${reportNumber(errors)} could not be checked`,
    capped && 'more to check',
    paused_until && (daily_limit_reached ? 'daily limit reached' : 'server unavailable'),
  ].filter(Boolean).join(', ');
}

function reportOrders(orders, now) {
  const today = new Date(now - new Date(now).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const having = (status) => orders.filter((order) => order.order_status === status).length;
  const active = orders.filter((order) => order.order_status === ORDER_STATUS.ACTIVE);
  const deadlines = active.map((order) => String(order.return_by_date ?? '').slice(0, 10));
  const known = deadlines.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
  return `${orders.length} (${Object.values(ORDER_STATUS).map((s) => `${having(s)} ${s}`).join(', ')}); `
    + `of the active ones, ${known.filter((date) => date < today).length} past the deadline, `
    + `${active.length - known.length} without a deadline`;
}

function reportPanel(panel) {
  if (!panel) return 'never opened';
  const orders = panel.view === 'orders'
    ? `${reportNumber(panel.active)} active, ${reportNumber(panel.expired)} expired, ${reportNumber(panel.returned)} returned`
    : reportWord(REPORT_VIEWS, panel.view);
  return `showed ${orders} at ${reportTime(panel.at)}, size ${reportNumber(panel.width)}x${reportNumber(panel.height)}`;
}

/**
 * @param {Object} facts
 * @param {number} facts.now
 * @param {string} facts.version - of Reclaim
 * @param {string} facts.browser - for example "Chrome 143"
 * @param {string} facts.system - for example "macOS"
 * @param {boolean} facts.signedIn
 * @param {{scanInProgress: boolean}|null} facts.worker - null if it did not answer
 * @param {Object} facts.storage - a copy of chrome.storage.local
 * @returns {string}
 */
function buildReport({ now, version, browser, system, signedIn, worker, storage }) {
  const { log, panel, problems } = pickActivity(storage);
  const size = (key) => Object.keys(storage[key] || {}).length;
  const pausedUntil = storage[STORAGE_KEYS.SCAN_PAUSED_UNTIL_MS];
  const isRunning = !!worker?.scanInProgress;
  // Only the newest scan can still be running.
  const newestScan = log.find((entry) => entry.trigger);

  const background = worker ? `running, ${isRunning ? 'scanning now' : 'no scan now'}` : 'did not answer';
  const pause = pausedUntil > now ? `, paused until ${reportTime(pausedUntil)}` : '';
  const problemLines = problems
    .sort((a, b) => b.last_at - a.last_at)
    .map((p) => `${reportTime(p.last_at)}  ${p.place}: ${reportProblem(p)}${p.count > 1 ? `, ${reportCount(p.count, 'time')}` : ''}`);

  return [
    `Reclaim report, ${reportTime(now)} (${reportTimeZone(now)})`,
    'No store names, order details or email text.',
    '',
    `Reclaim ${version}, ${browser}, ${system}`,
    `Google sign-in: ${signedIn ? 'yes' : 'no'}`,
    `Background: ${background}${pause}`,
    `Panel: ${reportPanel(panel)}`,
    `Orders saved: ${reportOrders(Object.values(storage[STORAGE_KEYS.ORDERS_BY_KEY] || {}), now)}`,
    `Emails: ${size(STORAGE_KEYS.PROCESSED_EMAIL_IDS)} checked, ${size(STORAGE_KEYS.RETRY_QUEUE)} waiting for another try`,
    `Full 60-day check: ${storage[STORAGE_KEYS.BACKFILL_COMPLETE] ? 'finished' : 'not finished'}`,
    '',
    'Activity, newest first',
    ...(log.length ? log.map((entry) =>
      `${reportTime(entry.at)}  ${reportActivity(entry, isRunning && entry === newestScan)}`) : ['none']),
    '',
    'Problems, newest first',
    ...(problemLines.length ? problemLines : ['none']),
  ].join('\n');
}

/** Gather the facts and build the report. For extension pages. */
async function createReport() {
  await saveProblems();
  const tooLate = new Promise((resolve) => setTimeout(resolve, REPORT_WORKER_TIMEOUT_MS, null));
  const askWorker = chrome.runtime.sendMessage({ type: 'GET_REFRESH_STATE' })
    .then((answer) => answer?.state || null, () => null);
  // Never asks the user to sign in, and the token itself goes nowhere.
  const askGoogle = chrome.identity.getAuthToken({ interactive: false })
    .then((answer) => !!answer?.token, () => false);

  const [worker, signedIn, storage] = await Promise.all([
    Promise.race([askWorker, tooLate]),
    Promise.race([askGoogle, tooLate]),
    chrome.storage.local.get(null),
  ]);
  return buildReport({
    now: Date.now(),
    version: chrome.runtime.getManifest().version,
    browser: `Chrome ${navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] || '?'}`,
    system: navigator.userAgentData?.platform || 'unknown system',
    signedIn: !!signedIn,
    worker,
    storage,
  });
}
