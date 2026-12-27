/**
 * Reminders: the user hears about a return window before it closes.
 *
 * Time passes hour by hour, as it does for the alarm behind the reminders.
 */

const { makeApp, HOUR, DAY } = require('./fake-app.js');

async function makeShopper(order = {}) {
  const app = makeApp();
  // 8:00 local time, before the first reminder of the day, in any time zone.
  app.clock.now = new Date(2026, 0, 15, 8).getTime();
  await app.reminders.initializeReminders();

  app.dateIn = (days) => {
    const date = new app.clock.Date();
    date.setDate(date.getDate() + days);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((part) => String(part).padStart(2, '0')).join('-');
  };
  app.buy = (key, details) => app.store.upsertOrder({
    order_key: key,
    order_status: 'active',
    merchant_domain: `${key}.example`,
    merchant_display_name: key,
    item_summary: 'Lamp',
    deadline_confidence: 'exact',
    source_email_ids: [],
    ...details,
  });
  /** Let time pass with the browser open: the alarm fires every hour. */
  app.pass = async (ms) => {
    for (const end = app.clock.now + ms; app.clock.now < end;) {
      app.clock.advance(HOUR);
      for (const alarm of Object.values(app.chrome.alarms.active)) {
        await app.chrome.alarms.onAlarm.emit(alarm);
      }
    }
  };
  app.shown = app.chrome.notifications.shown;
  app.daysBefore = (date) => app.shown.map(({ at }) => {
    const [year, month, day] = date.split('-').map(Number);
    return Math.round((new Date(year, month - 1, day) - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  });

  if (order.days !== undefined) {
    const { days, ...details } = order;
    app.deadline = app.dateIn(days);
    await app.buy('Nike', { return_by_date: app.deadline, ...details });
  }
  return app;
}

describe('Reminders - when they come', () => {
  it('come 7, 3 and 1 days before the deadline', async () => {
    const app = await makeShopper({ days: 10 });

    await app.pass(14 * DAY);

    assertEqual(app.daysBefore(app.deadline), [7, 3, 1], 'Three reminders, none after the deadline');
  });

  it('come during the day, not at night', async () => {
    const app = await makeShopper({ days: 10 });

    await app.pass(14 * DAY);

    const hours = app.shown.map(({ at }) => at.getHours());
    assert(hours.length === 3 && hours.every((h) => h >= 9 && h < 21), `Shown at ${hours}`);
  });

  it('are not repeated for every one missed while the computer was off', async () => {
    const app = await makeShopper({ days: 10 });

    app.clock.advance(8 * DAY); // past both the 7-day and the 3-day reminder
    await app.pass(DAY - HOUR);

    assertEqual(app.shown.length, 1, 'One reminder on return');
  });

  it('come for a last day even if every earlier one was missed', async () => {
    const app = await makeShopper({ days: 10 });

    app.clock.advance(10 * DAY);
    await app.pass(12 * HOUR);

    assertEqual(app.daysBefore(app.deadline), [0], 'Reminded on the last day');
  });

  it('start over when the deadline moves', async () => {
    const app = await makeShopper({ days: 7 });
    await app.pass(DAY);
    assertEqual(app.shown.length, 1, 'Reminded about the first deadline');

    const moved = app.dateIn(20);
    await app.buy('Nike', { return_by_date: moved, return_by_date_entered: true });
    await app.pass(21 * DAY);

    assertEqual(app.daysBefore(moved).slice(1), [7, 3, 1], 'Reminded about the new one');
  });

  it('treat a date with and without a time as the same deadline', async () => {
    const app = await makeShopper({ days: 7 });
    await app.pass(DAY);

    await app.buy('Nike', { return_by_date: `${app.deadline}T00:00:00` });
    await app.pass(DAY);

    assertEqual(app.shown.length, 1, 'Not reminded twice');
  });

  it('are tried again if Chrome could not show them', async () => {
    const app = await makeShopper({ days: 7 });
    app.chrome.notifications.broken = true;
    await app.pass(DAY);

    app.chrome.notifications.broken = false;
    await app.pass(DAY);

    assertEqual(app.shown.length, 1, 'Shown once it works again');
  });
});

describe('Reminders - which orders', () => {
  it('skip orders that need no action', async () => {
    const app = await makeShopper();
    const soon = { return_by_date: app.dateIn(3) };
    await app.buy('returned', { ...soon, order_status: 'returned' });
    await app.buy('dismissed', { ...soon, order_status: 'dismissed' });
    await app.buy('cancelled', { ...soon, order_status: 'cancelled' });
    await app.buy('too-late', { return_by_date: app.dateIn(-1) });
    await app.buy('no-date', { deadline_confidence: 'unknown' });

    await app.pass(5 * DAY);

    assertEqual(app.shown, [], 'Nothing to remind about');
  });

  it('include estimated deadlines, and say so', async () => {
    const app = await makeShopper({ days: 3, deadline_confidence: 'estimated' });

    await app.pass(DAY);

    assertEqual(app.shown.length, 1, 'Reminded without a known delivery date');
    assert(/estimate/i.test(app.shown[0].message), app.shown[0].message);
  });
});

describe('Reminders - what they say', () => {
  it('name the store, the item and the last day', async () => {
    const app = await makeShopper();
    app.clock.advance(2 * HOUR); // Thu, Jan 15, 10:00
    for (const return_by_date of ['2026-01-19', '2026-01-16', '2026-01-15']) {
      await app.buy('Nike', { return_by_date });
      await app.reminders.sendDueReminders();
    }

    assertEqual(app.shown.map(({ title, message }) => [title, message]), [
      ['Return by Mon, Jan 19: Nike', 'Lamp'],
      ['Return by tomorrow: Nike', 'Lamp'],
      ['Return by today: Nike', 'Lamp'],
    ], 'Texts');
  });

  it('put several orders in one notification, most urgent first', async () => {
    const app = await makeShopper();
    await app.buy('Zara', { return_by_date: app.dateIn(7) });
    await app.buy('Nike', { return_by_date: app.dateIn(1) });
    await app.buy('Gap', { return_by_date: app.dateIn(5), deadline_confidence: 'estimated' });

    await app.pass(2 * HOUR);

    assertEqual(app.shown.length, 1, 'One notification');
    assertEqual(app.shown[0].title, '3 returns are due soon', 'Title');
    assert(/^Nike: tomorrow\nGap: .+ \(estimated\)\nZara: .+$/.test(app.shown[0].message),
      app.shown[0].message);
  });

  it('do not list more than fits', async () => {
    const app = await makeShopper();
    for (let i = 0; i < 9; i++) await app.buy(`Shop ${i}`, { return_by_date: app.dateIn(2) });

    await app.pass(DAY);

    assertEqual(app.shown[0].message.split('\n').length, 4, 'Four lines');
    assert(app.shown[0].message.endsWith('and 6 more'), app.shown[0].message);
  });

  it('open Gmail when clicked', async () => {
    const app = await makeShopper();

    await app.chrome.notifications.onClicked.emit('notification-1');
    assertEqual(app.chrome.tabs.open.map((tab) => tab.url), ['https://mail.google.com/'], 'New tab');

    app.chrome.tabs.open[0].active = false;
    await app.chrome.notifications.onClicked.emit('notification-2');
    assertEqual(app.chrome.tabs.open.map((tab) => tab.active), [true], 'Uses the open tab next time');
    assertEqual(app.chrome.windows.focused, 1, 'And brings its window to the front');
  });
});

describe('Reminders - count on the toolbar icon', () => {
  it('shows how many returns are due within a week', async () => {
    const app = await makeShopper();
    await app.buy('today', { return_by_date: app.dateIn(0) });
    await app.buy('in-a-week', { return_by_date: app.dateIn(7) });
    await app.buy('later', { return_by_date: app.dateIn(8) });
    await app.buy('too-late', { return_by_date: app.dateIn(-1) });

    assertEqual(app.chrome.action.badge, '2', 'Today and in a week');

    await app.store.updateOrderStatus('today', 'returned');
    assertEqual(app.chrome.action.badge, '1', 'Drops when one is returned');

    await app.pass(DAY);
    assertEqual(app.chrome.action.badge, '2', 'Follows the calendar');
  });

  it('is empty when nothing is due', async () => {
    const app = await makeShopper({ days: 20 });

    assertEqual(app.chrome.action.badge, '', 'No count');
  });

  it('is there again after the browser restarts', async () => {
    const app = await makeShopper({ days: 2 });
    app.chrome.action.badge = '';

    await app.reminders.initializeReminders();

    assertEqual(app.chrome.action.badge, '1', 'Restored');
  });
});
