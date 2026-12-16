// /verify-session treats a Checkout as a completed purchase when Stripe
// collected payment, or when a 100% promotion finished the session at $0
// (payment_status no_payment_required and status complete).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { sessionCountsAsPaid, purchaseAmountDollars } = require('../server');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('paid passes', () => {
  assert.equal(sessionCountsAsPaid({ payment_status: 'paid', status: 'complete', amount_total: 799 }), true);
  assert.equal(sessionCountsAsPaid({ payment_status: 'paid', status: 'open', amount_total: 799 }), true);
  assert.equal(purchaseAmountDollars({ amount_total: 799 }), 7.99);
});

test('no_payment_required and complete passes', () => {
  const session = { payment_status: 'no_payment_required', status: 'complete', amount_total: 0, currency: 'usd' };
  assert.equal(sessionCountsAsPaid(session), true);
  assert.equal(purchaseAmountDollars(session), 0);
  assert.notEqual(purchaseAmountDollars(session), null);
});

test('unpaid and open is rejected', () => {
  assert.equal(sessionCountsAsPaid({ payment_status: 'unpaid', status: 'open', amount_total: 799 }), false);
  assert.equal(sessionCountsAsPaid({ payment_status: 'unpaid', status: 'complete', amount_total: 799 }), false);
  assert.equal(sessionCountsAsPaid({ payment_status: 'no_payment_required', status: 'open', amount_total: 0 }), false);
  assert.equal(sessionCountsAsPaid({ payment_status: 'no_payment_required', amount_total: 0 }), false);
  assert.equal(sessionCountsAsPaid(null), false);
  assert.equal(sessionCountsAsPaid({}), false);
});

test('verify-session returns a $0 total and checkout allows promotion codes', () => {
  const server = read('server.js');
  assert.match(server, /const paid = sessionCountsAsPaid\(session\)/);
  assert.match(server, /const amount = purchaseAmountDollars\(session\)/);
  assert.match(server, /if \(amount !== null\) body\.amount = amount/);
  assert.match(server, /allow_promotion_codes:\s*true/);
  const app = read('index.html');
  assert.match(app, /drLyraTrackPurchase\(sessionId,\s*data\.amount\)/);
  assert.doesNotMatch(app, /if\s*\(\s*data\.amount\s*\)/);
});

function loadPurchaseTracker() {
  const tracks = [];
  const purchases = [];
  const store = {};
  const sandbox = {
    window: {
      location: { pathname: '/app', search: '', hash: '' },
    },
    document: {
      createElement() { return {}; },
      getElementsByTagName() {
        return [{ parentNode: { insertBefore() {} } }];
      },
    },
    sessionStorage: {
      getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
      setItem(key, value) { store[key] = String(value); },
      removeItem(key) { delete store[key]; },
    },
    Number,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('scripts/tiktok.js'), sandbox, { filename: 'scripts/tiktok.js' });
  sandbox.window.ttq = { track(...args) { tracks.push(args); } };
  sandbox.window.gtag = (...args) => { purchases.push(args); };
  return {
    tracks,
    purchases,
    store,
    track: sandbox.window.drLyraTrackPurchase,
  };
}

test('a $0 total still fires CompletePayment and the GA4 purchase event once', () => {
  const sessionId = 'cs_test_FAKESESSION_zero_total';
  const { tracks, purchases, store, track } = loadPurchaseTracker();

  track(sessionId, 0);

  assert.equal(tracks.length, 1);
  assert.equal(tracks[0][0], 'CompletePayment');
  assert.deepEqual(JSON.parse(JSON.stringify(tracks[0][1])), {
    value: 0,
    currency: 'USD',
    content_type: 'product',
    content_id: 'drlyra-report',
  });
  assert.equal(typeof tracks[0][2].event_id, 'string');
  assert.notEqual(tracks[0][2].event_id, '');
  assert.notEqual(tracks[0][2].event_id, sessionId);
  assert.ok(!sessionId.includes(tracks[0][2].event_id));
  assert.ok(!JSON.stringify(tracks[0]).includes(sessionId));

  assert.equal(purchases.length, 1);
  assert.equal(purchases[0][0], 'event');
  assert.equal(purchases[0][1], 'purchase');
  assert.equal(purchases[0][2].value, 0);
  assert.equal(purchases[0][2].currency, 'USD');
  assert.equal(purchases[0][2].transaction_id, tracks[0][2].event_id);

  track(sessionId, 0);
  assert.equal(tracks.length, 1, 'the reload guard did not block a second $0 purchase');
  assert.equal(purchases.length, 1);
  assert.equal(store.drlyra_purchase_tracked, '1');

  const paid = loadPurchaseTracker();
  paid.track(sessionId);
  assert.equal(paid.tracks[0][1].value, 7.99);
  assert.equal(paid.purchases[0][2].value, 7.99);
});
