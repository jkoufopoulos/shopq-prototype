/**
 * Sends the emails of tests/eval/clothes_emails.py through the extension.
 *
 * The server's answers were saved for the exact groups of emails the extension
 * sends, because the server joins emails of one order within a group. Run as a
 * program, this prints those groups for tests/eval/record_realistic.py.
 */

const fs = require('fs');
const path = require('path');
const { makeApp, DAY } = require('./fake-app.js');

const FIXTURE = path.join(__dirname, '../../../tests/eval/fixtures/clothes-cards.json');
const load = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf-8'));

const ids = (emails) => emails.map((email) => email.email_id).join(' ');
const sentAt = (email) => Date.parse(`${email.sent}Z`);

function start(saved, at) {
  const app = makeApp();
  app.clock.now = at;
  app.backend.answer = (email) => {
    if (!saved.cards) return 'ok';
    const group = ids(app.backend.received.at(-1));
    if (!(group in saved.cards)) {
      throw new Error(`No saved answer for the emails ${group}. Run: python tests/eval/record_realistic.py`);
    }
    return saved.cards[group][email.email_id] || 'ok';
  };
  return app;
}

const receive = (app, { id, sent, body, ...email }) => app.gmail.receive(id, {
  ...email, body: body || 'Read by the server only.', ageMs: app.clock.now - sentAt({ sent }),
});

/** Someone who installs Reclaim today: two months of email, in as many scans as it takes. */
async function firstScan(saved) {
  const app = start(saved, sentAt(saved.emails.at(-1)) + DAY);
  saved.emails.forEach((email) => receive(app, email));
  let result;
  do { result = await app.scan('manual', 60); } while (result.stats.capped);
  return app;
}

/** Someone who already has Reclaim: a scan after each email. */
async function asTheyArrive(saved) {
  const app = start(saved, sentAt(saved.emails[0]) - DAY);
  await app.scan('manual', 60);
  for (const email of saved.emails) {
    app.clock.now = sentAt(email);
    receive(app, email);
    await app.scan('manual', 7);
  }
  return app;
}

/** What is wrong with how an order is shown. Nothing, if it is right. */
function problems(expected, stored) {
  const day = (date) => (date || 'none').slice(0, 10);
  const shown = stored.filter((order) => order.order_status === 'active'
    && order.source_email_ids.some((id) => expected.emails.includes(id)));
  if (!expected.return_by) return shown.length ? ['shown'] : [];
  const own = shown.filter((order) => order.order_id?.toUpperCase() === expected.number.toUpperCase());
  if (!own.length) return [shown.length ? 'only shown as part of another order, or without its number' : 'missing'];
  const [order] = own;
  const found = [];
  if (shown.length > 1) found.push(`its emails are spread over ${shown.length} orders`);
  if (day(order.return_by_date) !== expected.return_by) {
    found.push(`return by ${day(order.return_by_date)}, not ${expected.return_by}`);
  }
  if (!order.item_summary.includes(expected.item)) found.push(`named "${order.item_summary}"`);
  return found;
}

module.exports = { load, firstScan, asTheyArrive, problems };

if (require.main === module) {
  const { log } = console;
  console.log = () => {};
  (async () => {
    const saved = { emails: load().emails };
    const groups = [];
    for (const app of [await firstScan(saved), await asTheyArrive(saved)]) {
      groups.push(...app.backend.received.map((emails) => emails.map((email) => email.email_id)));
    }
    log(JSON.stringify(groups));
  })();
}
