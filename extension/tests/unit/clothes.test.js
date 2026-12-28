/**
 * Two months of someone who buys a lot of clothes, many of them nearly the same
 * (tests/eval/clothes_emails.py). Every order has to be shown, once, with the
 * right name, number and return date.
 */

const { load, firstScan, asTheyArrive, problems } = require('./clothes-shopper.js');

// Some 260 scans, at the same time as all the other tests.
const SCANS_TIMEOUT_MS = 60_000;

const saved = load();
const ways = {
  'the first scan of two months': firstScan(saved),
  'a scan after each email': asTheyArrive(saved),
};

describe('Clothes - every order, once, with the right return date', () => {
  for (const [way, scanned] of Object.entries(ways)) {
    for (const order of saved.orders) {
      it(`${order.name}: ${way}`, async () => {
        const found = problems(order, await (await scanned).store.getAllOrders());
        if (order.known_gap) assert(found.length > 0, `Known gap: ${order.known_gap}`);
        else assertEqual(found.join('; '), '', order.name);
      }, SCANS_TIMEOUT_MS);
    }
  }
});
