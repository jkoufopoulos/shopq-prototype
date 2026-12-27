/**
 * Return Reminders
 *
 * Loading: importScripts (service worker)
 * Dependencies: config.js, utils.js, schema.js, store.js, lifecycle.js
 *
 * Tells the user before a return window closes: a notification a few days
 * ahead (CONFIG.REMINDER_DAYS), and a count of returns due soon on the toolbar
 * icon.
 */

const REMINDER_ALARM_NAME = 'returnwatch_reminders';
const MAX_REMINDER_LINES = 4; // about what a notification shows before cutting off

/**
 * Which reminder an order is due for now. With 2 days left that is the 3-day
 * one: after time away only the latest matters, not every one missed.
 *
 * @param {Order} order
 * @returns {string|null} Identifies the reminder, so it is sent only once and
 *   again if the deadline moves. null if no reminder is due.
 */
function getCurrentReminder(order) {
  if (!shouldShowInReturnWatch(order)) return null;
  const daysLeft = getDaysRemaining(order);
  const steps = CONFIG.REMINDER_DAYS.filter((days) => daysLeft <= days);
  return steps.length ? `${order.return_by_date.split('T')[0]}/${Math.min(...steps)}` : null;
}

/**
 * @param {Order} order
 * @returns {string} "today", "tomorrow" or "Thu, Jan 15"
 */
function formatReminderDate(order) {
  const daysLeft = getDaysRemaining(order);
  if (daysLeft === 0) return 'today';
  if (daysLeft === 1) return 'tomorrow';
  return parseCalendarDate(order.return_by_date)
    .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

/**
 * @param {Order[]} orders - At least one, most urgent first
 * @returns {{title: string, message: string}}
 */
function formatReminder(orders) {
  const isEstimate = (order) => order.deadline_confidence === DEADLINE_CONFIDENCE.ESTIMATED;
  const store = (order) => order.merchant_display_name || 'Your order';

  if (orders.length === 1) {
    const [order] = orders;
    const item = order.item_summary || 'Your order';
    return {
      title: `Return by ${formatReminderDate(order)}: ${store(order)}`,
      message: isEstimate(order) ? `${item}\nThis date is an estimate. Check with the store.` : item,
    };
  }

  const lines = orders.map((order) =>
    `${store(order)}: ${formatReminderDate(order)}${isEstimate(order) ? ' (estimated)' : ''}`);
  if (lines.length > MAX_REMINDER_LINES) {
    const hidden = lines.splice(MAX_REMINDER_LINES - 1);
    lines.push(`and ${hidden.length} more`);
  }
  return { title: `${orders.length} returns are due soon`, message: lines.join('\n') };
}

/**
 * Notify the user about every order that is due for a reminder it hasn't had.
 */
async function sendDueReminders() {
  const hour = new Date().getHours();
  if (hour < CONFIG.REMINDER_HOURS.from || hour >= CONFIG.REMINDER_HOURS.until) return;

  const alreadySent = await getSentReminders();
  const current = {};
  const due = [];
  for (const order of await getAllOrders()) {
    const reminder = getCurrentReminder(order);
    if (!reminder) continue;
    current[order.order_key] = reminder;
    if (alreadySent[order.order_key] !== reminder) due.push(order);
  }
  if (due.length === 0) return;

  due.sort((a, b) => getDaysRemaining(a) - getDaysRemaining(b));
  await chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    ...formatReminder(due),
  });
  // Saved only once it was shown. Orders no longer due drop out here.
  await setSentReminders(current);
}

/**
 * Show how many returns are due soon on the toolbar icon.
 * @param {Order[]} orders
 */
function showDueCount(orders) {
  const count = orders.filter((order) => shouldShowInReturnWatch(order)
    && getDaysRemaining(order) <= CONFIG.EXPIRING_SOON_DAYS).length;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
}

/**
 * Set up reminders. Runs every time the service worker starts, so listeners
 * are added before anything is awaited: Chrome only delivers the event that
 * woke the worker to listeners that exist by then.
 */
async function initializeReminders() {
  chrome.notifications.onClicked.addListener(async (notificationId) => {
    chrome.notifications.clear(notificationId);
    await openGmail();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    const orders = area === 'local' && changes[STORAGE_KEYS.ORDERS_BY_KEY];
    if (orders) showDueCount(Object.values(orders.newValue || {}));
  });

  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== REMINDER_ALARM_NAME) return;
    try {
      showDueCount(await getAllOrders()); // the calendar moved, even if no order changed
      await sendDueReminders();
    } catch (error) {
      // Not marked as sent, so the next alarm tries again.
      console.error('[ReturnWatch:Reminders] FAILED', error.message);
    }
  });

  // Chrome may drop alarms when the browser restarts. The first check comes
  // right away, so a short session still gets its reminders.
  if (!(await chrome.alarms.get(REMINDER_ALARM_NAME))) {
    chrome.alarms.create(REMINDER_ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 60 });
  }

  chrome.action.setBadgeBackgroundColor({ color: '#C14B3A' });
  showDueCount(await getAllOrders());
}
