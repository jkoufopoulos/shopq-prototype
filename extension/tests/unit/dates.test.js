/**
 * A deadline is a calendar date: "Jan 15" means all of Jan 15, wherever the
 * user is. The server sends it with a time, the date picker without one.
 */

const { makeApp } = require('./fake-app.js');

function inTimeZone(zone, run) {
  const original = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

function utilsAt(...localTime) {
  const app = makeApp();
  app.clock.now = new Date(...localTime).getTime();
  return loadModuleFunctions('modules/shared/utils.js', { Date: app.clock.Date });
}

describe('Dates - days until a deadline', () => {
  for (const zone of ['America/Los_Angeles', 'UTC', 'Asia/Tokyo']) {
    it(`counts calendar days in ${zone}`, () => inTimeZone(zone, () => {
      for (const [label, hour] of [['just after midnight', 0], ['late evening', 23]]) {
        const { getDaysUntil } = utilsAt(2026, 0, 15, hour, 30);
        for (const time of ['', 'T00:00:00', 'T18:45:00']) {
          assertEqual(
            ['2026-01-14', '2026-01-15', '2026-01-16', '2026-02-15'].map((d) => getDaysUntil(d + time)),
            [-1, 0, 1, 31], `${label}, dates like 2026-01-15${time}`);
        }
      }
    }));

    it(`shows the date that was typed in ${zone}`, () => inTimeZone(zone, () => {
      const { parseCalendarDate } = utilsAt(2026, 0, 1);
      for (const text of ['2026-03-19', '2026-03-19T00:00:00']) {
        assertEqual(parseCalendarDate(text).toDateString(), 'Thu Mar 19 2026', text);
      }
    }));
  }

  it('has no answer without a date', () => {
    const { getDaysUntil } = utilsAt(2026, 0, 15);
    assertEqual([getDaysUntil(null), getDaysUntil(undefined), getDaysUntil('')], [null, null, null], 'null');
  });
});
