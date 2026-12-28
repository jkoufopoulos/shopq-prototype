/**
 * Runs the extension's real store, API client, scanner, refresh and reminder
 * modules together against a fake Gmail, a fake backend, a fake Chrome and a
 * fake clock, so tests can follow an email or an order over several days.
 *
 * Only the outside world is faked. Anything that decides whether an email is
 * checked or a reminder is sent is the production code.
 */

const REAL_CONFIG = require('../../modules/shared/config.js');
const { loadModuleFunctions } = require('./load-module.js');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Field limits enforced by ExtractEmail in reclaim/api/routes/extract.py.
const SERVER_LIMITS = { from_address: 500, subject: 2000, body: 50000, body_html: 500000 };

function makeClock(startMs) {
  const clock = { now: startMs, advance(ms) { clock.now += ms; } };
  clock.Date = class extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else super(clock.now);
    }
    static now() { return clock.now; }
  };
  return clock;
}

function makeEvent() {
  const listeners = [];
  return {
    addListener: (listener) => { listeners.push(listener); },
    emit: (...args) => Promise.all(listeners.map((listener) => listener(...args))),
  };
}

function makeChrome(clock) {
  const onChanged = makeEvent();
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const area = (areaName) => {
    const data = {};
    return {
      data,
      get: async (keys) => {
        const wanted = keys == null ? Object.keys(data) : [].concat(keys);
        const found = {};
        for (const key of wanted) {
          // Like the real API: values are copies, and absent keys are absent.
          if (key in data) found[key] = copy(data[key]);
        }
        return found;
      },
      set: async (values) => {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: data[key], newValue: copy(value) };
          data[key] = copy(value);
        }
        await onChanged.emit(changes, areaName);
      },
    };
  };

  const alarms = {};
  const notifications = {
    shown: [], // { at, title, message }
    broken: false,
    onClicked: makeEvent(),
    create: async (options) => {
      if (notifications.broken) throw new Error('Unable to download all specified images.');
      notifications.shown.push({ at: new clock.Date(), title: options.title, message: options.message });
      return `notification-${notifications.shown.length}`;
    },
    clear: async () => {},
  };
  const action = {
    badge: '',
    setBadgeText: async ({ text }) => { action.badge = text; },
    setBadgeBackgroundColor: async () => {},
  };
  const tabs = {
    open: [], // { id, windowId, url, active }
    get: async () => ({}),
    onUpdated: makeEvent(),
    onActivated: makeEvent(),
    onRemoved: makeEvent(),
    query: async (filter, callback) => {
      const found = tabs.open.filter((tab) => tab.url.startsWith('https://mail.google.com/'));
      callback?.(found);
      return found;
    },
    create: async ({ url }) => { tabs.open.push({ id: tabs.open.length + 1, windowId: 1, url, active: true }); },
    update: async (id, change) => { Object.assign(tabs.open.find((tab) => tab.id === id), change); },
    sendMessage: async () => {},
  };

  return {
    storage: { local: area('local'), session: area('session'), onChanged },
    alarms: {
      active: alarms,
      onAlarm: makeEvent(),
      create: (name, info) => {
        const firstRun = info.when ?? clock.now + info.periodInMinutes * MINUTE;
        alarms[name] = { name, ...info, scheduledTime: firstRun };
      },
      clear: (name) => { delete alarms[name]; },
      get: async (name) => alarms[name],
    },
    notifications,
    action,
    tabs,
    windows: { focused: null, async update(id) { this.focused = id; } },
    runtime: { id: 'test-extension-id' },
  };
}

const jsonResponse = (url, status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const base64Url = (text) => Buffer.from(text, 'utf-8').toString('base64url');

/**
 * @param {Object} [options]
 * @param {Object} [options.config] - CONFIG values to override
 */
function makeApp({ config = {} } = {}) {
  const clock = makeClock(Date.UTC(2026, 0, 15, 12, 0, 0));
  const chrome = makeChrome(clock);

  const gmail = {
    messages: [],
    /** Return a response, or throw, to replace Gmail's normal answer. */
    intercept: () => undefined,
    /**
     * Add an email that arrived `ageMs` ago. `purchase` says whether Gmail puts
     * it in its Purchases category.
     */
    receive(id, {
      ageMs = HOUR,
      from = 'Shop <orders@shop.example>',
      subject = `Order ${id}`,
      body = `Your order ${id} is confirmed.`,
      html = null,
      purchase = true,
    } = {}) {
      gmail.messages.push({ id, date: clock.now - ageMs, from, subject, body, html, purchase });
      return id;
    },
    receiveMany(count, prefix = 'msg') {
      // Oldest first, a minute apart, so scan order is predictable.
      return Array.from({ length: count }, (_, i) =>
        gmail.receive(`${prefix}-${i}`, { ageMs: (count - i) * MINUTE }));
    },
    failure: (status, reason) => ({ status, body: { error: { errors: [{ reason }] } } }),
  };

  const backend = {
    received: [], // every batch, as arrays of emails
    answered: [], // email IDs that got a final answer, in order
    /**
     * What the backend says about one email: 'ok' (not a purchase), 'error',
     * 'daily_limit', or a return card if it is a purchase.
     */
    answer: () => 'ok',
    /** Return an HTTP status to fail the whole request. */
    requestStatus: () => 200,
    dailyLimitResetsInS: 3600,
    get sentIds() { return backend.received.flat().map((email) => email.email_id); },
  };

  function answerGmail(url) {
    const path = url.split('/users/me')[1];
    const intercepted = gmail.intercept(path);
    if (intercepted) return jsonResponse(url, intercepted.status, intercepted.body);

    if (path.startsWith('/messages?')) {
      const query = new URLSearchParams(path.split('?')[1]).get('q');
      const newerThan = clock.now - Number(query.match(/newer_than:(\d+)d/)[1]) * DAY;
      const after = Number(query.match(/after:(\d+)/)?.[1] || 0) * 1000;
      const subjectWords = query.match(/^subject:\((.*?)\)/)?.[1].replaceAll('"', '').split(' OR ');
      const matches = subjectWords
        ? (m) => subjectWords.some((words) => m.subject.toLowerCase().includes(words))
        : (m) => query.startsWith('category:purchases') && m.purchase;
      const found = gmail.messages
        .filter((m) => matches(m) && m.date >= newerThan && m.date >= after)
        .sort((a, b) => b.date - a.date);
      return jsonResponse(url, 200, { messages: found.map(({ id }) => ({ id, threadId: id })) });
    }

    const id = path.match(/\/messages\/([^?]+)/)[1];
    const message = gmail.messages.find((m) => m.id === id);
    if (!message) return jsonResponse(url, 404, gmail.failure(404, 'notFound').body);
    const parts = [{ mimeType: 'text/plain', body: { data: base64Url(message.body) } }];
    if (message.html) parts.push({ mimeType: 'text/html', body: { data: base64Url(message.html) } });
    return jsonResponse(url, 200, {
      id,
      internalDate: String(message.date),
      snippet: message.body.replace(/\s+/g, ' ').slice(0, 200),
      payload: {
        mimeType: 'multipart/alternative',
        headers: [
          { name: 'Subject', value: message.subject },
          { name: 'From', value: message.from },
        ],
        parts,
      },
    });
  }

  function answerBackend(url, options) {
    const { emails } = JSON.parse(options.body);
    backend.received.push(emails);

    const status = backend.requestStatus(emails);
    if (status !== 200) return jsonResponse(url, status, { detail: 'failed' });
    const tooLong = emails.some((email) => Object.entries(SERVER_LIMITS)
      .some(([field, max]) => [...(email[field] || '')].length > max));
    if (tooLong) return jsonResponse(url, 422, { detail: 'string_too_long' });

    const results = emails.map((email) => {
      const answer = backend.answer(email);
      const isCard = typeof answer === 'object';
      if (isCard || answer === 'ok') backend.answered.push(email.email_id);
      if (isCard) return { email_id: email.email_id, success: true, card: answer };
      return {
        email_id: email.email_id,
        success: false,
        rejection_reason: answer === 'ok' ? 'classifier:not a purchase' : answer,
        retry_reason: answer === 'ok' ? null : answer,
      };
    });
    const overLimit = results.filter((r) => r.retry_reason === 'daily_limit').length;
    return jsonResponse(url, 200, {
      results,
      stats: {
        total: emails.length,
        cards_extracted: results.filter((r) => r.success).length,
        over_daily_limit: overLimit,
        daily_limit_resets_in_s: overLimit ? backend.dailyLimitResetsInS : null,
      },
    });
  }

  const shared = {
    chrome,
    Date: clock.Date,
    CONFIG: {
      ...REAL_CONFIG,
      API_REQUEST_DELAY_MS: 0,
      GMAIL_RETRY_BASE_MS: 0,
      GMAIL_RETRY_MAX_MS: 0,
      GMAIL_RETRY_MAX_ATTEMPTS: 2,
      ...config,
    },
    URL,
    URLSearchParams,
    getAuthToken: async () => 'fake-token',
    fetch: async (url, options) => (url.includes('gmail.googleapis.com')
      ? answerGmail(url)
      : answerBackend(url, options)),
  };

  // Reloaded here so "today" follows the fake clock.
  Object.assign(shared, loadModuleFunctions('modules/shared/utils.js', shared));

  // These two call each other, as globals do in the extension.
  const resolution = loadModuleFunctions('modules/storage/resolution.js', {
    ...shared,
    computeNormalizedMerchant: (order) => store.computeNormalizedMerchant(order),
  });
  const store = loadModuleFunctions('modules/storage/store.js', {
    ...shared,
    ...resolution,
    computeReturnByDate: (order) => lifecycle.computeReturnByDate(order),
  });
  const api = loadModuleFunctions('modules/returns/api.js', shared);
  const filter = loadModuleFunctions('modules/pipeline/filter.js', shared);
  const scanner = loadModuleFunctions('modules/sync/scanner.js', { ...shared, ...store, ...api, ...filter });
  const activity = loadModuleFunctions('modules/diagnostics/activity.js', shared);
  const loadRefresh = () => loadModuleFunctions('modules/sync/refresh.js', {
    ...shared,
    ...store,
    ...activity,
    scanPurchases: scanner.scanPurchases,
  });
  const refresh = loadRefresh();
  const lifecycle = loadModuleFunctions('modules/pipeline/lifecycle.js', { ...shared, ...store });
  const reminders = loadModuleFunctions('modules/sync/reminders.js', {
    ...shared,
    ...store,
    ...lifecycle,
  });

  return {
    clock,
    chrome,
    gmail,
    backend,
    store,
    refresh,
    reminders,
    activity,
    /** Run a scan the way Chrome would trigger it. Returns null if it was skipped. */
    scan: (trigger = 'tab_focus', windowDays = 7) => refresh.triggerScan(windowDays, trigger),
    /** Start the service worker again: storage stays, memory is lost. */
    restart: async () => {
      const restarted = loadRefresh();
      restarted.initializeRefreshSystem();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return restarted;
    },
  };
}

module.exports = { makeApp, MINUTE, HOUR, DAY };
