/**
 * The "Copy report" button.
 *
 * The report has to say enough to find a problem without a screenshot, and
 * nothing about what the user bought.
 */

const { makeApp, MINUTE, HOUR, DAY } = require('./fake-app.js');

const loadActivity = (overrides = {}) => loadModuleFunctions('modules/diagnostics/activity.js', overrides);
const { buildReport } = loadModuleFunctions('modules/diagnostics/report.js', loadActivity());

const ABOUT = { version: '1.0.0', browser: 'Chrome 143', system: 'macOS', signedIn: true, worker: { scanInProgress: false } };
const reportOf = async (app, about = {}) =>
  buildReport({ ...ABOUT, ...about, now: app.clock.now, storage: await app.chrome.storage.local.get(null) });
const assertIncludes = (text, part, what) => assert(text.includes(part), `${what}: "${part}" in\n${text}`);

describe('Report - scans', () => {
  it('says what started a scan, how long it looked back and what it found', async () => {
    const app = makeApp();
    app.gmail.receiveMany(3);
    app.backend.answer = () => 'ok';
    await app.scan('gmail_load', 60);

    assertIncludes(await reportOf(app), 'scan (Gmail opened), 60 days, 0 s: 3 emails found, 3 checked, 0 orders', 'scan');
  });

  it('says why a scan failed', async () => {
    const app = makeApp();
    app.gmail.intercept = () => app.gmail.failure(403, 'insufficientPermissions');
    await app.scan('manual', 30).catch(() => {});

    assertIncludes(await reportOf(app), 'failed, Error: Gmail API error: 403 (insufficientPermissions)', 'scan');
  });

  it('says so when Chrome stopped the extension in the middle of a scan', async () => {
    const app = makeApp();
    await app.activity.recordScanStart({ at: app.clock.now, trigger: 'periodic', window_days: 3 });

    assertIncludes(await reportOf(app), 'did not finish', 'stopped');
    assertIncludes(await reportOf(app, { worker: { scanInProgress: true } }), 'still running', 'running');
  });

  it('counts emails that wait for another try', async () => {
    const app = makeApp();
    app.gmail.receiveMany(3);
    app.backend.answer = (email) => (email.email_id === 'msg-0' ? 'ok' : 'error');
    await app.scan();

    const report = await reportOf(app);
    assertIncludes(report, '1 checked, 2 waiting for another try', 'waiting');
    assertIncludes(report, '2 could not be checked', 'scan');
  });

  it('says until when scans are paused, and why', async () => {
    const app = makeApp();
    app.gmail.receiveMany(2);
    app.backend.answer = () => 'daily_limit';
    await app.scan();

    const report = await reportOf(app);
    assertIncludes(report, 'paused until', 'pause');
    assertIncludes(report, 'daily limit reached', 'reason');
  });

  it('shows an update without a scan after it', async () => {
    const app = makeApp();
    await app.scan();
    app.clock.advance(5 * MINUTE);
    await app.activity.recordVersion('update', '1.0.1');

    const activity = (await reportOf(app)).split('Activity')[1];
    assert(activity.indexOf('updated to 1.0.1') < activity.indexOf('scan ('), 'The update is the newest');
  });

  it('keeps only the newest entries', async () => {
    const app = makeApp();
    for (let i = 0; i < 60; i++) {
      app.clock.advance(HOUR);
      await app.scan();
    }
    const stored = (await app.chrome.storage.local.get(null)).activity_log;
    assertEqual(stored.length, 30, 'Stored');
    assertEqual(stored[0].at, app.clock.now, 'Newest first');
  });
});

describe('Report - state', () => {
  it('counts orders by status, and what the panel showed last', async () => {
    const app = makeApp();
    const order = (days, status = 'active') => ({
      order_status: status,
      return_by_date: days === null ? null : new Date(app.clock.now + days * DAY).toISOString().slice(0, 10),
    });
    await app.chrome.storage.local.set({
      orders_by_key: { a: order(9), b: order(-9), c: order(null), d: order(9, 'returned'), e: order(9, 'dismissed') },
      activity_panel: { at: app.clock.now, view: 'orders', active: 2, expired: 1, returned: 1, width: 320, height: 905 },
    });

    const report = await reportOf(app);
    assertIncludes(report, 'Orders saved: 5 (3 active, 1 returned, 1 dismissed, 0 cancelled)', 'orders');
    assertIncludes(report, '1 past the deadline, 1 without a deadline', 'deadlines');
    assertIncludes(report, 'showed 2 active, 1 expired, 1 returned', 'panel');
    assertIncludes(report, '320x905', 'panel size');
  });

  it('works on a new install and when the background does not answer', async () => {
    const report = buildReport({ ...ABOUT, worker: null, signedIn: false, now: Date.now(), storage: {} });
    assertIncludes(report, 'Background: did not answer', 'background');
    assertIncludes(report, 'Google sign-in: no', 'sign-in');
    assertIncludes(report, 'Panel: never opened', 'panel');
    assertIncludes(report, 'Orders saved: 0', 'orders');
  });
});

describe('Report - problems', () => {
  /** Record what a console.error() call leaves behind. */
  async function problemsAfter(...calls) {
    const app = makeApp();
    const activity = loadActivity({ chrome: app.chrome, Date: app.clock.Date });
    for (const args of calls) activity.recordProblem('worker', args);
    await activity.saveProblems();
    return { app, activity, report: await reportOf(app) };
  }

  it('names the kind of error', async () => {
    const { report } = await problemsAfter(
      ['[ReturnWatch:Crypto]', 'Decryption failed:', new DOMException('', 'OperationError')],
      ['[ReturnWatch:Crypto]', 'Could not load the key:', String(new DOMException('zebra', 'DataError'))],
      ['[ReturnWatch:Scanner]', 'BATCH_CHUNK_ERROR', '1/3', 'Failed to extract email batch: 503 upstream']);
    assertIncludes(report, 'Crypto, DataError', 'error given as text');
    assertIncludes(report, 'Crypto, OperationError', 'crypto');
    assertIncludes(report, 'Scanner BATCH_CHUNK_ERROR, Failed to extract email batch: 503', 'batch');
    assert(!report.includes('upstream'), 'Without the text of the reply');
  });

  it('counts a repeated problem instead of listing it again', async () => {
    const call = ['[ReturnWatch:Scanner]', 'SAVE_FAILED', 'id-1', 'x'];
    const { report } = await problemsAfter(...Array(40).fill(call));
    assertEqual(report.split('SAVE_FAILED').length - 1, 1, 'Listed once');
    assertIncludes(report, '40 times', 'count');
  });

  it('keeps counting after a restart, and keeps only the newest', async () => {
    const { app } = await problemsAfter(['[ReturnWatch:A]', 'FIRST_ONE']);
    const activity = loadActivity({ chrome: app.chrome, Date: app.clock.Date });
    app.clock.advance(MINUTE);
    activity.recordProblem('worker', ['[ReturnWatch:A]', 'FIRST_ONE']);
    await activity.saveProblems();
    assertIncludes(await reportOf(app), '2 times', 'after a restart');

    for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXY') {
      app.clock.advance(MINUTE);
      activity.recordProblem('worker', ['[ReturnWatch:B]', `PROBLEM_${letter}`]);
    }
    await activity.saveProblems();
    const report = await reportOf(app);
    assertIncludes(report, 'PROBLEM_Y', 'newest');
    assert(!report.includes('FIRST_ONE'), 'The oldest is gone');
  });

  it('finds the line in our code, not the recorder', async () => {
    const { codeLocation } = loadActivity();
    const id = 'a'.repeat(32);
    assertEqual(codeLocation(`Error: x\n    at console.error (chrome-extension://${id}/modules/diagnostics/activity.js:9:1)\n`
      + `    at scan (chrome-extension://${id}/modules/sync/scanner.js:957:17)`), 'scanner.js:957', 'Location');
    assertEqual(codeLocation('Error: x\n    at https://mail.google.com/mail/u/0/some.js:1:1'), '', 'Not Gmail\'s');
  });

  it('still prints errors to the console, and never breaks what called it', async () => {
    const printed = [];
    const console = { error: (...args) => printed.push(args), warn: () => {} };
    const activity = loadActivity({
      console,
      addEventListener: () => {},
      chrome: { storage: { local: { get: async () => { throw new Error('storage is busy'); } } } },
    });
    activity.watchForProblems('worker');
    console.error('a', 1);
    console.error(Object.create(null), undefined, null, Symbol('s'));
    await activity.saveProblems();
    assertEqual(printed.length, 2, 'Printed');
    assertEqual(printed[0], ['a', 1], 'Unchanged');
  });
});

describe('Report - privacy', () => {
  it('has nothing private in it, wherever private text turns up', async () => {
    const app = makeApp();
    const secret = (n) => `Zebra${n} zebra-${n}@zebra.example`;
    const activity = loadActivity({ chrome: app.chrome, Date: app.clock.Date });

    // A purchase, all the way through a scan
    app.gmail.receive('zebra-message-id', { subject: secret(1), body: secret(2) });
    app.backend.answer = (email) => ({
      id: 'zebra-card-id', merchant: secret(3), merchant_domain: 'zebra.example', item_summary: secret(4),
      order_number: 'ZEBRA-123', return_by_date: '2026-02-01', status: 'active', confidence: 'exact',
      source_email_ids: [email.email_id],
    });
    await app.scan();
    assert(Object.keys((await app.chrome.storage.local.get(null)).orders_by_key).length === 1, 'The order was saved');

    // A scan that fails with text from an email
    app.gmail.intercept = () => { throw new Error(secret(5)); };
    await app.scan('manual', 30).catch(() => {});

    // Errors of every shape
    const named = new Error(secret(6));
    named.name = secret(7);
    const parse = (() => { try { return JSON.parse(`${secret(8)}`); } catch (e) { return e; } })();
    for (const args of [
      [secret(9)], ['[ReturnWatch:Scanner]', secret(10), secret(11)], ['[ReturnWatch:Scanner]', 'SAVE_FAILED', 'zebra-id', secret(12)],
      [named], [parse], [{ message: secret(13) }], [{ zebra: secret(14) }], [[secret(15)]], [`Failed to extract email batch: 500 ${secret(16)}`],
      [`[ReturnWatch:${secret(17)}]`, 'X'], ['ZEBRA_STORE', 'ZEBRA_STORE'], [`Gmail API error: 403 (${secret(18)})`],
    ]) activity.recordProblem('worker', args);
    await activity.saveProblems();

    const recorded = Object.entries(await app.chrome.storage.local.get(null)).filter(([key]) => key.startsWith('activity_'));
    assert(recorded.length === 2, 'Scans and problems are recorded');
    assert(!/zebra/i.test(JSON.stringify(recorded)), 'Nothing private in what is recorded');

    // Storage with private text where a number or a fixed word belongs
    const stored = await app.chrome.storage.local.get(null);
    for (const order of Object.values(stored.orders_by_key)) Object.assign(order, { order_status: secret(19), return_by_date: secret(20) });
    stored.activity_panel = { at: secret(21), view: secret(22), active: secret(23), width: secret(24) };
    stored.activity_log.push({ at: app.clock.now, trigger: secret(25), window_days: secret(26), total: secret(27), failed: secret(28) });
    stored.activity_log.push({ at: app.clock.now, version: secret(29), reason: secret(30) });
    stored.scan_paused_until_ms = secret(31);
    stored.activity_problems_panel = [{ what: secret(32), count: secret(33), last_at: app.clock.now }];
    stored.activity_problems_worker.push({ what: [secret(34)], count: 1, last_at: secret(35) });

    const report = buildReport({ ...ABOUT, now: app.clock.now, storage: stored });
    assert(!/zebra/i.test(report), `Nothing private in\n${report}`);
    assertIncludes(report, 'Scanner SAVE_FAILED', 'Still useful');
  });
});
