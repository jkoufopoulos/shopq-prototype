/**
 * No email is lost.
 *
 * Every purchase email Gmail returns must end up with an answer from the
 * backend, whatever goes wrong in between. Each test breaks one thing, then
 * checks a later scan still gets the affected emails answered.
 */

const { makeApp, MINUTE, HOUR, DAY } = require('./fake-app.js');

const sorted = (ids) => [...ids].sort();

describe('No email is lost - daily AI limit', () => {
  it('checks the emails over the limit once it resets', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(25);
    let allowance = 12;
    app.backend.answer = () => (allowance-- > 0 ? 'ok' : 'daily_limit');

    await app.scan();
    assertEqual(app.backend.answered.length, 12, 'Only the first 12 fit in the limit');

    allowance = 100;
    app.clock.advance(HOUR + MINUTE);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids),
      'Each email is answered exactly once');
  });

  it('stops sending as soon as the limit is reached', async () => {
    const app = makeApp();
    app.gmail.receiveMany(50);
    app.backend.answer = () => 'daily_limit';

    await app.scan();

    assertEqual(app.backend.received.length, 1, 'One batch is enough to find out');
  });

  it('makes automatic scans wait for the reset, but lets a manual refresh through', async () => {
    const app = makeApp();
    app.gmail.receiveMany(3);
    app.backend.answer = () => 'daily_limit';
    await app.scan();

    app.clock.advance(20 * MINUTE);
    await app.scan('tab_focus');
    assertEqual(app.backend.received.length, 1, 'Automatic scan is skipped while waiting');

    await app.scan('manual', 30);
    assertEqual(app.backend.received.length, 2, 'Manual refresh goes through');
  });

  it('picks up again by itself at the reset, even with Gmail closed', async () => {
    const app = makeApp();
    app.gmail.receiveMany(3);
    app.backend.answer = () => 'daily_limit';

    await app.scan();

    const alarm = app.chrome.alarms.active['returnwatch_backfill_scan'];
    assert(alarm, 'An alarm is set to continue');
    assertEqual(alarm.when, app.clock.now + HOUR, 'It first fires when the limit resets');
  });

  it('stops waiting as soon as a manual refresh gets answers', async () => {
    const app = makeApp({ config: { MAX_MESSAGES_PER_SCAN_CYCLE: 2 } });
    app.gmail.receiveMany(6);
    app.backend.dailyLimitResetsInS = 12 * 3600;
    app.backend.answer = () => 'daily_limit';
    await app.scan();

    app.backend.answer = () => 'ok';
    await app.scan('manual');
    assertEqual(app.backend.answered.length, 2, 'The manual refresh checked what fits in one scan');
    const alarm = app.chrome.alarms.active['returnwatch_backfill_scan'];
    assert(alarm.scheduledTime <= app.clock.now + HOUR, 'The rest does not wait for the old reset time');

    app.clock.advance(20 * MINUTE);
    await app.scan('tab_focus');
    assertEqual(app.backend.answered.length, 4, 'Automatic scans run again');
  });
});

describe('No email is lost - one email fails', () => {
  it('tries it again later, although the date cursor has moved past it', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(5);
    let broken = true;
    app.backend.answer = (email) => (broken && email.email_id === 'msg-2' ? 'error' : 'ok');

    await app.scan();
    assert(!app.backend.answered.includes('msg-2'), 'Not answered by the first scan');

    broken = false;
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
  });

  it('says so until it has been checked, not only right after it failed', async () => {
    const app = makeApp();
    app.gmail.receive('order');
    app.backend.answer = () => 'error';
    const first = await app.scan();

    app.clock.advance(10 * MINUTE);
    const second = await app.scan();

    app.backend.answer = () => 'ok';
    app.clock.advance(HOUR);
    const third = await app.scan();

    assertEqual([first, second, third].map((scan) => scan.stats.awaiting_retry), [1, 1, 0],
      'Emails still waiting after each scan');
  });

  it('finds it even when it is older than the scan window', async () => {
    const app = makeApp();
    app.gmail.receive('old-order', { ageMs: 40 * DAY });
    app.gmail.receive('new-order');
    let broken = true;
    app.backend.answer = (email) => (broken && email.email_id === 'old-order' ? 'error' : 'ok');
    await app.scan();

    broken = false;
    app.clock.advance(HOUR);
    await app.scan('periodic', 3);

    assertEqual(sorted(app.backend.answered), ['new-order', 'old-order'], 'Both answered');
  });

  it('waits longer after each failure and gives up in the end', async () => {
    const app = makeApp();
    app.gmail.receive('poison');
    app.gmail.receive('fine');
    app.backend.answer = (email) => (email.email_id === 'poison' ? 'error' : 'ok');

    // Four scans a day for 30 days.
    for (let i = 0; i < 30 * 4; i++) {
      await app.scan();
      app.clock.advance(6 * HOUR);
    }

    const tries = app.backend.sentIds.filter((id) => id === 'poison').length;
    assertEqual(tries, 10, 'Costs at most 10 AI calls');
    assertEqual(await app.store.getRetryQueue(), {}, 'Nothing is left waiting');
  });

  it('drops an email that was deleted from Gmail in the meantime', async () => {
    const app = makeApp();
    app.gmail.receive('deleted');
    app.gmail.receive('fine');
    app.backend.answer = (email) => (email.email_id === 'deleted' ? 'error' : 'ok');
    await app.scan();

    app.gmail.messages = app.gmail.messages.filter((m) => m.id !== 'deleted');
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(await app.store.getRetryQueue(), {}, 'No longer waiting');
  });
});

describe('No email is lost - the extension updates', () => {
  it('still retries an email that was waiting', async () => {
    const app = makeApp();
    app.gmail.receive('old-order', { ageMs: 40 * DAY });
    app.backend.answer = () => 'error';
    await app.scan();

    await app.store.resetScanState(); // what an update does
    app.backend.answer = () => 'ok';
    app.clock.advance(HOUR);
    await app.scan('periodic', 3);

    assertEqual(app.backend.answered, ['old-order'], 'Found, although the scan covers 3 days');
  });

  it('does not keep a pause that the old version set', async () => {
    const app = makeApp();
    app.gmail.receiveMany(3);
    app.backend.answer = () => 'daily_limit';
    await app.scan();

    await app.store.resetScanState();

    assertEqual(await app.store.getScanPausedUntil(), 0, 'Free to scan again');
  });
});

describe('No email is lost - older emails are checked again after an update', () => {
  /** An app that has checked everything, updated `sinceScanMs` after its last scan. */
  async function updatedApp(sinceScanMs) {
    const app = makeApp();
    app.gmail.receive('old-order', { ageMs: 40 * DAY });
    app.gmail.receive('new-order', { ageMs: DAY });
    await app.scan('gmail_load', 60);
    app.backend.answered.length = 0;
    app.clock.advance(sinceScanMs);

    app.refresh = await app.restart();
    await app.refresh.checkAllEmailsAgain();
    return app;
  }

  for (const [when, sinceScanMs] of [['5 minutes', 5 * MINUTE], ['90 minutes', 90 * MINUTE], ['7 hours', 7 * HOUR]]) {
    it(`when Gmail loads, ${when} after the last scan`, async () => {
      const app = await updatedApp(sinceScanMs);
      await app.refresh.onGmailLoad();
      assertEqual(sorted(app.backend.answered), ['new-order', 'old-order'], 'Both are checked');
    });

    it(`when the user switches to Gmail, ${when} after the last scan`, async () => {
      const app = await updatedApp(sinceScanMs);
      await app.refresh.onTabFocus();
      assertEqual(sorted(app.backend.answered), ['new-order', 'old-order'], 'Both are checked');
    });
  }

  it('by itself, when nobody touches the open Gmail tab', async () => {
    const app = await updatedApp(5 * MINUTE);
    const alarm = app.chrome.alarms.active.returnwatch_backfill_scan;
    assert(alarm, 'An alarm is set');
    assert(alarm.scheduledTime <= app.clock.now + MINUTE, 'It goes off within a minute');
    await app.refresh.onBackfillAlarm();
    assertEqual(sorted(app.backend.answered), ['new-order', 'old-order'], 'Both are checked');
  });

  it('also if Chrome stops the extension before the check', async () => {
    const app = await updatedApp(5 * MINUTE);
    const restarted = await app.restart();
    await restarted.onTabFocus();
    assertEqual(sorted(app.backend.answered), ['new-order', 'old-order'], 'Both are checked');
  });

  it('only once', async () => {
    const app = await updatedApp(5 * MINUTE);
    await app.refresh.onGmailLoad();
    app.clock.advance(HOUR);
    await app.refresh.onTabFocus();
    assertEqual(app.backend.answered.length, 2, 'The next scan sends nothing again');
    assert(!app.chrome.alarms.active.returnwatch_backfill_scan, 'The alarm is off');
  });

  it('but not after a normal restart', async () => {
    const app = makeApp();
    app.gmail.receive('old-order', { ageMs: 40 * DAY });
    await app.scan('gmail_load', 60);
    app.clock.advance(5 * MINUTE);
    const restarted = await app.restart();
    assertEqual(await restarted.onGmailLoad(), null, 'No scan');
  });
});

describe('No email is lost - the backend fails', () => {
  it('retries a batch that failed while later batches went through', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(25);
    app.backend.requestStatus = (emails) => (emails[0].email_id === 'msg-0' ? 500 : 200);

    await app.scan();
    assertEqual(app.backend.answered.length, 15, 'The other batches are answered right away');

    app.backend.requestStatus = () => 200;
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
  });

  it('stops after two failed batches in a row instead of burning the daily limit', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(100);
    app.backend.answer = () => 'error';

    await app.scan();
    assertEqual(app.backend.sentIds.length, 20, 'Two batches of 10, then it stops');

    app.backend.answer = () => 'ok';
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
  });

  it('survives an outage of several days', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(3);
    app.backend.answer = () => 'error';
    for (let i = 0; i < 5 * 24; i++) {
      await app.scan();
      app.clock.advance(HOUR);
    }

    app.backend.answer = () => 'ok';
    app.clock.advance(5 * DAY);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'Answered once the outage is over');
  });
});

describe('No email is lost - Gmail or the network fails', () => {
  for (const step of ['metadata', 'full']) {
    it(`retries an email when the connection drops while fetching it (${step})`, async () => {
      const app = makeApp();
      const ids = app.gmail.receiveMany(4);
      app.gmail.intercept = (path) => {
        if (path.includes('msg-1') && path.includes(`format=${step}`)) {
          throw new TypeError('Failed to fetch');
        }
      };
      await app.scan();

      app.gmail.intercept = () => undefined;
      app.clock.advance(HOUR);
      await app.scan();

      assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
    });
  }

  it('retries when access was refused, because that says nothing about the email', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(2);
    app.gmail.intercept = (path) =>
      (path.includes('format=full') ? app.gmail.failure(401, 'authError') : undefined);
    await app.scan();

    app.gmail.intercept = () => undefined;
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
  });

  it('reports a failed search instead of treating it as an empty inbox', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(2);
    app.gmail.intercept = (path) =>
      (path.startsWith('/messages?') ? app.gmail.failure(503, 'backendError') : undefined);

    let failure = null;
    try {
      await app.scan('gmail_load', 60);
    } catch (error) {
      failure = error;
    }
    assert(failure, 'The scan fails, so the user is told');

    app.gmail.intercept = () => undefined;
    app.clock.advance(HOUR);
    await app.scan();

    assertEqual(sorted(app.backend.answered), sorted(ids), 'The next scan starts from the same place');
  });
});

describe('No email is lost - oversized email', () => {
  it('trims a long email so the server accepts the whole batch', async () => {
    const app = makeApp();
    app.gmail.receiveMany(9);
    app.gmail.receive('long', { body: 'x'.repeat(60000), html: `<p>${'y'.repeat(600000)}</p>` });

    await app.scan();

    assertEqual(app.backend.answered.length, 10, 'All ten are answered in the first scan');
  });

  it('never cuts an emoji in half, which the server also rejects', async () => {
    const app = makeApp();
    app.gmail.receive('emoji', { body: 'x'.repeat(49999) + '🎁'.repeat(10) });

    await app.scan();

    const { body } = app.backend.received[0][0];
    assert(!/[\uD800-\uDBFF]$/.test(body), 'Does not end in half an emoji');
    assertEqual(body.length, 49999, 'Ends right before the emoji that would not fit');
  });
});

describe('No email is lost - large backlog', () => {
  it('does not go back to re-reading weeks of email because a retried one is old', async () => {
    const app = makeApp({ config: { BATCH_CHUNK_SIZE: 2 } });
    for (const id of ['old-0', 'old-1', 'old-2']) app.gmail.receive(id, { ageMs: 40 * DAY });
    app.gmail.receive('fine', { ageMs: DAY });
    app.backend.answer = (email) => (email.email_id === 'fine' ? 'ok' : 'error');
    await app.scan();
    const { internal_date_ms: cursor } = await app.store.getLastScanState();

    // The next scan gets through its first batch, then hits the daily limit.
    app.clock.advance(HOUR);
    app.gmail.receive('new', { ageMs: MINUTE });
    let allowance = 2;
    app.backend.answer = () => (allowance-- > 0 ? 'ok' : 'daily_limit');
    await app.scan();

    const after = (await app.store.getLastScanState()).internal_date_ms;
    assert(after >= cursor, 'The date cursor never moves backwards');
  });

  it('leaves a waiting email alone when the search returns it again', async () => {
    // While a backlog is being worked through the date cursor stays put, so
    // every cycle's search returns the failed email again.
    const app = makeApp({ config: { MAX_MESSAGES_PER_SCAN_CYCLE: 5, BATCH_CHUNK_SIZE: 5 } });
    const ids = app.gmail.receiveMany(12);
    let broken = true;
    app.backend.answer = (email) => (broken && email.email_id === 'msg-11' ? 'error' : 'ok');

    for (let cycle = 0; cycle < 4; cycle++) {
      await app.scan('backfill', 60);
      app.clock.advance(MINUTE);
    }
    assertEqual(app.backend.sentIds.filter((id) => id === 'msg-11').length, 1,
      'Tried once, not once per cycle');
    assertEqual(app.backend.answered.length, 11, 'It does not hold up the others');

    broken = false;
    app.clock.advance(HOUR);
    await app.scan();
    assertEqual(sorted(app.backend.answered), sorted(ids), 'Each email is answered exactly once');
  });
});

describe('No email is lost - saving the orders', () => {
  /** The backend finds an order in every email, all from the same store. */
  const findOrders = (app) => {
    app.backend.answer = ({ email_id: id }) => ({
      merchant: 'Target',
      merchant_domain: 'target.com',
      order_number: `10020030040${id.split('-')[1]}`,
      item_summary: `Lamp ${id}`,
      source_email_ids: [id],
    });
  };
  const savedEmails = async (app) =>
    sorted((await app.store.getAllOrders()).flatMap((order) => order.source_email_ids));

  it('saves every order of a store that numbers its orders with digits only', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(12);
    findOrders(app);

    await app.scan();

    assertEqual(await savedEmails(app), sorted(ids), 'Every order is saved');
    assertEqual(sorted(app.backend.sentIds), sorted(ids), 'Each email is sent once');
  });

  it('one order that could not be saved does not hold up the others', async () => {
    const app = makeApp();
    const ids = app.gmail.receiveMany(12);
    findOrders(app);
    const { local } = app.chrome.storage;
    const { set } = local;
    local.set = async (values) => {
      const isLamp3 = (order) => order.source_email_ids.includes('msg-3');
      if (Object.values(values.orders_by_key || {}).some(isLamp3)) throw new Error('Not saved');
      return set(values);
    };

    await app.scan();
    assertEqual(await savedEmails(app), sorted(ids.filter((id) => id !== 'msg-3')),
      'The other orders are saved');
    assertEqual(Object.keys(await app.store.getRetryQueue()), ['msg-3'], 'Only its own email waits');

    local.set = set;
    app.clock.advance(HOUR);
    await app.scan();
    assertEqual(await savedEmails(app), sorted(ids), 'It is saved on the second try');
    assertEqual(app.backend.sentIds.length, 13, 'No other email is sent twice');
  });
});
