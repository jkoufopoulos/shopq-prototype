/**
 * Loads the real extension in a real Chromium and checks what the user sees.
 * Covers what the unit tests can't: the sidebar's HTML, the popup, icons,
 * notifications and the toolbar badge.
 *
 * Usage: npm run test:e2e
 * Needs a browser once: npx playwright install chromium
 * (or point CHROMIUM_PATH at an existing Chromium)
 * To test the store package instead, point EXTENSION_PATH at the unzipped folder.
 *
 * Nothing reaches the network. Gmail is a blank local page that holds the
 * sidebar, and stands in for the content script by exchanging messages with it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const EXTENSION = process.env.EXTENSION_PATH || path.resolve(__dirname, '../..');
const TIME_ZONE = 'America/New_York'; // behind UTC, where date bugs show

const tests = [];
const test = (name, run) => tests.push({ name, run });

function expectMatch(actual, pattern, what) {
  if (!pattern.test(actual)) throw new Error(`${what}: expected ${pattern}, got "${actual}"`);
}
function expectNoMatch(actual, pattern, what) {
  if (pattern.test(actual)) throw new Error(`${what}: did not expect ${pattern}, got "${actual}"`);
}

/** Today's date plus `days`, as the date picker writes it. */
function dateIn(days) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date());
  const [year, month, day] = today.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

const order = (key, details) => ({
  order_key: key,
  order_status: 'active',
  merchant_display_name: key,
  merchant_domain: `${key}.example`,
  item_summary: 'Lamp',
  deadline_confidence: 'exact',
  source_email_ids: [],
  ...details,
});

const fakeGmail = (extensionId) => `<!doctype html><body>
  <iframe id="sidebar" src="chrome-extension://${extensionId}/returns-sidebar.html" width="380" height="700"></iframe>
  <script>
    window.received = [];
    addEventListener('message', (event) => received.push(event.data));
    window.send = (message) =>
      document.getElementById('sidebar').contentWindow.postMessage(message, '*');
  </script>`;

/** A fresh browser with the extension installed. */
async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-e2e-'));
  const context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
    headless: true,
    timezoneId: TIME_ZONE,
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      // Google's sign-in window is outside the reach of context.route() below.
      '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
  });
  const worker = context.serviceWorkers()[0]
    || await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => storageReady); // it would overwrite what a test stores

  const blocked = []; // addresses the extension tried to reach
  await context.route(/.*/, (route) => {
    const url = route.request().url();
    if (url.startsWith('chrome-extension://')) return route.continue();
    if (url.startsWith('https://mail.google.com/')) {
      return route.fulfill({ contentType: 'text/html', body: fakeGmail(extensionId) });
    }
    blocked.push(url);
    return route.abort();
  });

  context.setDefaultTimeout(5000); // a missing element should fail fast

  const browser = {
    worker,
    blocked,
    store: (values) => worker.evaluate((v) => chrome.storage.local.set(v), values),
    /** Open an extension page, such as the popup, in a tab. */
    async openPage(file) {
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/${file}`);
      return page;
    },
    /** Open Gmail with the sidebar and wait until the sidebar is ready. */
    async openSidebar({ at } = {}) {
      const page = await context.newPage();
      if (at) await page.clock.setFixedTime(at);
      await page.goto('https://mail.google.com/mail/u/0/');
      await page.waitForFunction(() =>
        window.received.some((m) => m.type === 'RECLAIM_RETURNS_SIDEBAR_READY'));
      const frame = page.frames().find((f) => f.url().includes('returns-sidebar.html'));
      return {
        frame,
        send: (message) => page.evaluate((m) => window.send(m), message),
        showOrders: (...orders) =>
          page.evaluate((m) => window.send(m), { type: 'RECLAIM_ORDERS_DATA', orders }),
        finishScan: (stats) =>
          page.evaluate((m) => window.send(m), { type: 'RECLAIM_SCAN_COMPLETE', result: { stats } }),
        text: async (selector = 'body') => (await frame.innerText(selector)).replace(/\s+/g, ' ').trim(),
        /** Give messages and the wizard time to land before checking. */
        settle: () => page.waitForTimeout(1200),
        /** Run code as the content script, in its own world inside the Gmail page. */
        async asContentScript(expression) {
          const devtools = await context.newCDPSession(page);
          const world = new Promise((resolve) => {
            devtools.on('Runtime.executionContextCreated', ({ context: { id, origin, auxData } }) => {
              if (origin.endsWith(extensionId) && !auxData.isDefault) resolve(id);
            });
          });
          await devtools.send('Runtime.enable');
          const { result } = await devtools.send('Runtime.evaluate', {
            contextId: await world, expression, awaitPromise: true, returnByValue: true,
          });
          return result.value;
        },
      };
    },
    async close() {
      await context.close();
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
  return browser;
}

const FINISHED = { awaiting_retry: 0, capped: false, paused_until: null, daily_limit_reached: false };

// ---------------------------------------------------------------------------
// Sidebar: dates
// ---------------------------------------------------------------------------

test('a date shows the same whether the user typed it or the server sent it', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar();
  await sidebar.showOrders(
    order('typed', { return_by_date: '2099-03-19' }),
    order('sent', { return_by_date: '2099-03-19T00:00:00' }));
  await sidebar.settle();

  expectMatch(await sidebar.text('[data-id="typed"]'), /Due Mar 19/, 'typed date');
  expectMatch(await sidebar.text('[data-id="sent"]'), /Due Mar 19/, 'server date');

  await sidebar.frame.click('[data-id="typed"]');
  expectMatch(await sidebar.text('.date-display-container'), /Thursday, Mar 19/, 'detail view');
});

test('an order stays in the list until its last day is over', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar({ at: new Date('2027-01-15T23:30:00-05:00') });
  await sidebar.showOrders(
    order('today', { return_by_date: '2027-01-15' }),
    order('tomorrow', { return_by_date: '2027-01-16' }),
    order('soon', { return_by_date: '2027-01-20T00:00:00' }),
    order('late', { return_by_date: '2027-01-14' }));
  await sidebar.settle();

  expectMatch(await sidebar.text('[data-id="today"]'), /Due today/, 'last day');
  expectMatch(await sidebar.text('[data-id="tomorrow"]'), /\b1 day left/, 'tomorrow');
  expectMatch(await sidebar.text('[data-id="soon"]'), /\b5 days left/, 'in five days');
  expectMatch(await sidebar.text('.expired-accordion'), /Expired \(1\)/, 'yesterday');
});

// ---------------------------------------------------------------------------
// Sidebar: scans that could not check everything
// ---------------------------------------------------------------------------

test('a scan that hit the daily limit says when it continues, not that all is done', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar();
  const pausedUntil = await sidebar.frame.evaluate(() => new Date().setHours(19, 0, 0, 0));
  await sidebar.finishScan({ ...FINISHED, awaiting_retry: 12, daily_limit_reached: true, paused_until: pausedUntil });
  await sidebar.showOrders();
  await sidebar.settle();

  const text = await sidebar.text();
  expectMatch(text, /as many emails as it can today.*7:00\sPM/, 'message');
  expectNoMatch(text, /no returns to track/i, 'message');
});

test('a scan that missed a few emails says it will try them again', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar();
  await sidebar.finishScan({ ...FINISHED, awaiting_retry: 2 });
  await sidebar.showOrders();
  await sidebar.settle();

  const text = await sidebar.text();
  expectMatch(text, /couldn't be checked/, 'message');
  expectNoMatch(text, /no returns to track/i, 'message');
});

test('a complete scan that finds nothing still says so', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar();
  await sidebar.finishScan(FINISHED);
  await sidebar.showOrders();
  await sidebar.settle();

  expectMatch(await sidebar.text('#list-view'), /No returns to track/, 'list');
});

test('a manual scan that failed is not shown as finished', async (browser) => {
  await browser.store({ onboarding_completed: true });
  const sidebar = await browser.openSidebar();
  // What the background answers when a scan throws, passed on by the content script.
  await sidebar.send({
    type: 'RECLAIM_SCAN_COMPLETE', result: { success: false, error: 'Gmail did not answer' },
  });
  await sidebar.showOrders();
  await sidebar.settle();

  const text = await sidebar.text();
  expectMatch(text, /Gmail did not answer/, 'message');
  expectNoMatch(text, /Scan complete/, 'message');
});

test('asking for a scan during the first one does not end it', async (browser) => {
  const sidebar = await browser.openSidebar();
  const answer = await browser.worker.evaluate(async () => {
    refreshState.scanInProgress = true;
    return onManualRefresh().catch((error) => ({ success: false, error: error.message }));
  });
  await sidebar.send({ type: 'RECLAIM_SCAN_COMPLETE', result: answer });
  await sidebar.showOrders();
  await sidebar.settle();

  expectMatch(await sidebar.text('#list-view'), /Finding return windows/, 'still scanning');
});

// ---------------------------------------------------------------------------
// Sidebar: first scan
// ---------------------------------------------------------------------------

test('the first scan waits for the rest of a large inbox', async (browser) => {
  const sidebar = await browser.openSidebar();
  await sidebar.finishScan({ ...FINISHED, capped: true });
  await sidebar.showOrders(order('Nike', { return_by_date: dateIn(5) }));
  await sidebar.settle();

  expectMatch(await sidebar.text('#list-view'), /Finding return windows/, 'still scanning');
});

test('the first scan does not wait for tomorrow when it hits the daily limit', async (browser) => {
  const sidebar = await browser.openSidebar();
  await sidebar.finishScan({
    ...FINISHED, capped: true, awaiting_retry: 90, daily_limit_reached: true, paused_until: Date.now() + 3600e3,
  });
  await sidebar.showOrders();
  await sidebar.settle();

  const text = await sidebar.text();
  expectMatch(text, /as many emails as it can today/, 'message');
  expectNoMatch(text, /No recent purchases found|Finding return windows/, 'message');
});

test('reloading Gmail during setup picks up where the user left off', async (browser) => {
  await browser.store({ backfill_complete: true, last_scan_epoch_ms: Date.now() });
  const sidebar = await browser.openSidebar();
  await sidebar.showOrders(order('Nike', { return_by_date: dateIn(5) }));
  await sidebar.settle();

  expectMatch(await sidebar.text('#list-view'), /Nike/, 'the list');
  expectMatch(await sidebar.text(), /Your inbox, scanned/, 'the first tip');
});

test('reloading Gmail during setup while scans are paused says so', async (browser) => {
  await browser.store({ scan_paused_until_ms: Date.now() + 3600e3 });
  const sidebar = await browser.openSidebar();
  await sidebar.showOrders();
  await sidebar.settle();

  const text = await sidebar.text();
  expectMatch(text, /couldn't be checked/, 'message');
  expectNoMatch(text, /No recent purchases found|Finding return windows/, 'message');
});

// ---------------------------------------------------------------------------
// Outside Gmail: icons, popup, reminders
// ---------------------------------------------------------------------------

test('every icon in the manifest is a valid image of the right size', async (browser) => {
  const page = await browser.openPage('popup.html');
  const sizes = await page.evaluate(async () => {
    const { icons, action } = chrome.runtime.getManifest();
    const check = async ([size, file]) => {
      const response = await fetch(chrome.runtime.getURL(file));
      const image = await createImageBitmap(await response.blob()).catch(() => null);
      return `${size}: ${image ? `${image.width}x${image.height}` : 'unreadable'}`;
    };
    return Promise.all([...Object.entries(icons), ...Object.entries(action.default_icon)].map(check));
  });
  for (const line of sizes) expectMatch(line, /^(\d+): \1x\1$/, 'icon');
});

test('clicking the toolbar icon opens the popup, with counts that match the list', async (browser) => {
  const popupFile = await browser.worker.evaluate(() => chrome.action.getPopup({}));
  expectMatch(popupFile, /popup\.html$/, 'toolbar popup');

  await browser.store({
    orders_by_key: {
      a: order('a', { return_by_date: dateIn(0) }),
      b: order('b', { return_by_date: dateIn(7) }),
      c: order('c', { return_by_date: dateIn(30) }),
    },
  });
  const page = await browser.openPage('popup.html');
  await page.waitForFunction(() => document.getElementById('activeCount').textContent !== '-');
  expectMatch(await page.innerText('#expiringCount'), /^2$/, 'due soon');
  expectMatch(await page.innerText('#activeCount'), /^3$/, 'tracked');
});

test('the popup says so when a scan could not check everything', async (browser) => {
  await browser.worker.evaluate(() => {
    scanPurchases = async () => ({
      success: true,
      stats: { capped: true, daily_limit_reached: true, paused_until: Date.now() + 3600e3 },
    });
  });
  const page = await browser.openPage('popup.html');
  await page.click('#scanEmails');
  await page.waitForFunction(() => !document.getElementById('scanEmails').disabled);

  expectMatch(await page.innerText('#statusMessage'), /as many emails as it can today/, 'message');
});

test('Copy report copies what happened, and nothing about the orders', async (browser) => {
  await browser.worker.evaluate(() => {
    scanPurchases = async () => { throw new Error('Failed to extract email batch: 500 Zebra lamp'); };
  });
  await browser.store({
    onboarding_completed: true,
    orders_by_key: { Zebra: order('Zebra', { return_by_date: dateIn(3), item_summary: 'Zebra lamp' }) },
  });
  const sidebar = await browser.openSidebar();
  await sidebar.showOrders(order('Zebra', { return_by_date: dateIn(3) }));
  await sidebar.frame.evaluate(() => console.error('Zebra lamp', new TypeError('Zebra lamp')));
  await browser.worker.evaluate(() => onManualRefresh().catch(() => {}));
  await sidebar.settle();

  const page = await browser.openPage('popup.html');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.click('#copyReport');
  await page.waitForFunction(() => document.getElementById('reportMessage').textContent);
  expectMatch(await page.innerText('#reportMessage'), /^Copied/, 'message');

  const report = await page.evaluate(() => navigator.clipboard.readText());
  expectMatch(await page.inputValue('#reportText'), /^Reclaim report/, 'shown');
  expectMatch(report, /Reclaim 1\.0\.0, Chrome \d+, \w+/, 'versions');
  expectMatch(report, /Background: running, no scan now/, 'background');
  expectMatch(report, /Panel: showed 1 active, 0 expired, 0 returned at .*, size 380x700/, 'panel');
  expectMatch(report, /Orders saved: 1 \(1 active/, 'orders');
  expectMatch(report, /installed 1\.0\.0/, 'install');
  expectMatch(report, /scan \(refresh button\), 60 days: failed, Error: Failed to extract email batch: 500/, 'scan');
  expectMatch(report, /worker: Refresh SCAN_FAILED, .* at refresh\.js:\d+/, 'place in the code');
  expectMatch(report, /panel: TypeError/, 'sidebar problem');
  expectNoMatch(report, /zebra/i, 'private text');
});

test('Copy report works while the rest of Reclaim does not', async (browser) => {
  const page = await browser.openPage('popup.html');
  await page.evaluate(() => {
    chrome.runtime.sendMessage = () => new Promise(() => {}); // never answers
    navigator.clipboard.writeText = async () => { throw new Error('not allowed'); };
  });
  await page.click('#copyReport');
  await page.waitForFunction(() => document.getElementById('reportMessage').textContent);

  expectMatch(await page.innerText('#reportMessage'), /Copy the selected text/, 'message');
  expectMatch(await page.inputValue('#reportText'), /Background: did not answer/, 'background');
  const selected = await page.evaluate(() => getSelection().toString().length);
  expectMatch(String(selected), /^[1-9]\d+$/, 'selected text');
});

test('a return due soon shows a notification and a count on the toolbar icon', async (browser) => {
  await browser.store({ orders_by_key: { a: order('Nike', { return_by_date: dateIn(2) }) } });

  const shown = await browser.worker.evaluate(async () => {
    CONFIG.REMINDER_HOURS = { from: 0, until: 24 }; // the test may run at night
    await sendDueReminders();
    await sendDueReminders(); // must not remind twice
    return {
      count: Object.keys(await chrome.notifications.getAll()).length,
      badge: await chrome.action.getBadgeText({}),
      alarm: (await chrome.alarms.get('returnwatch_reminders'))?.periodInMinutes,
    };
  });
  expectMatch(JSON.stringify(shown), /^\{"count":1,"badge":"1","alarm":60\}$/, 'reminder');
});

// ---------------------------------------------------------------------------
// Privacy: what the extension can see and who it reports to
// ---------------------------------------------------------------------------

test('Gmail is recognised without permission to read the browsing history', async (browser) => {
  await browser.openPage('popup.html');
  const sidebar = await browser.openSidebar();
  const answer = await sidebar.asContentScript(
    "chrome.runtime.sendMessage({ type: 'GET_ALL_ORDERS' }).then(JSON.stringify)");
  expectNoMatch(answer, /unauthorized|error/i, 'message from the Gmail page');

  const seen = await browser.worker.evaluate(async () => {
    await openGmail(); // must go to the open tab, not open a second one
    const gmail = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
    return {
      gmailTabs: gmail.length,
      focused: gmail[0]?.active,
      scansFollowIt: refreshState.gmailTabId === gmail[0]?.id,
      permissions: chrome.runtime.getManifest().permissions.includes('tabs'),
    };
  });
  expectMatch(JSON.stringify(seen),
    /^\{"gmailTabs":1,"focused":true,"scansFollowIt":true,"permissions":false\}$/, 'Gmail tab');
});

test('an update makes the next scan check all emails again', async (browser) => {
  await browser.store({ last_scan_epoch_ms: Date.now(), backfill_complete: true });
  const state = await browser.worker.evaluate(async () => {
    refreshState.lastScanEnd = Date.now(); // as read from storage at startup
    // Chrome reports an extension loaded by a test as installed, never as updated.
    chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '0.9.0' });
    await pipelineResetComplete;
    return {
      stale: isLastScanStale(),
      fullWindow: !(await getBackfillComplete()),
      alarm: !!(await chrome.alarms.get(REFRESH_CONFIG.BACKFILL_ALARM_NAME)),
    };
  });
  expectMatch(JSON.stringify(state),
    /^\{"stale":true,"fullWindow":true,"alarm":true\}$/, 'after the update');

  const page = await browser.openPage('popup.html');
  await page.click('#copyReport');
  await page.waitForFunction(() => document.getElementById('reportText').value);
  expectMatch(await page.inputValue('#reportText'), /updated to 1\.0\.0/, 'report');
});

test('an error in our own code is not sent to the maker of InboxSDK', async (browser) => {
  const sidebar = await browser.openSidebar();
  await sidebar.settle(); // InboxSDK has loaded
  await sidebar.asContentScript(
    "setTimeout(() => { throw new Error('order 112-1234567-1234567'); }, 0)");
  await sidebar.settle();

  expectNoMatch(browser.blocked.join(' '), /inboxsdk\.com\S*\/errors/, 'reported to');
});

// ---------------------------------------------------------------------------

(async () => {
  const only = process.argv[2];
  const selected = tests.filter(({ name }) => !only || name.includes(only));
  let failed = 0;
  // Each test gets its own browser, so run a few at a time.
  const queue = [...selected];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      let browser;
      try {
        browser = await launch();
        await next.run(browser);
        console.log(`  ✓ ${next.name}`);
      } catch (error) {
        failed++;
        console.log(`  ✗ ${next.name}\n      ${error.message.split('\n')[0]}`);
      } finally {
        await browser?.close();
      }
    }
  }));
  console.log(`\n  ${selected.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
