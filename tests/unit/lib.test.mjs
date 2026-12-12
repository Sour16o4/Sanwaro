// TZ=UTC node --test tests/unit/   (Vercel runs in UTC, so tests do too)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rupeesToPaise, formatRupees } from '../../lib/money.js';
import { localToUtc, formatDateTime } from '../../lib/time.js';
import { createHmac } from 'node:crypto';
import { checkoutSignatureOk, webhookSignatureOk } from '../../lib/razorpay.js';

test('rupeesToPaise parses rupee strings without floats', () => {
  assert.equal(rupeesToPaise('199.99'), 19999);
  assert.equal(rupeesToPaise('100'), 10000);
  assert.equal(rupeesToPaise('0.05'), 5);
  assert.equal(rupeesToPaise('0.5'), 50);
  assert.equal(rupeesToPaise(' 300 '), 30000);
  for (const bad of ['-1', '1.234', 'abc', '', '1e3', '1,000', null]) assert.equal(rupeesToPaise(bad), null, bad);
});

test('formatRupees', () => {
  assert.equal(formatRupees(30000), '₹300');
  assert.equal(formatRupees(150000), '₹1,500');
  assert.equal(formatRupees(29950), '₹299.50');
});

test('localToUtc treats the input as salon wall-clock time, not server time', () => {
  assert.equal(localToUtc('2026-10-24T10:00').toISOString(), '2026-10-24T04:30:00.000Z');
  assert.equal(localToUtc('2026-10-24T00:15').toISOString(), '2026-10-23T18:45:00.000Z'); // crosses midnight
  assert.equal(localToUtc('2026-07-01T12:00', 'Europe/London').toISOString(), '2026-07-01T11:00:00.000Z'); // DST
  assert.equal(localToUtc('not a date'), null);
});

test('formatDateTime shows IST on a UTC server', () => {
  assert.match(formatDateTime('2026-10-24T04:30:00Z'), /24 Oct.*10:00\s?am/i);
});

import { normalizePhone, depositReason } from '../../lib/validation.js';
import { toHttp } from '../../lib/errors.js';

test('normalizePhone accepts common Indian formats, rejects the rest', () => {
  for (const ok of ['9876543210', '+91 98765 43210', '098765-43210', '919876543210']) assert.equal(normalizePhone(ok), '9876543210', ok);
  for (const bad of ['12345', '5876543210', '98765432101', '', null, '+1 9876543210']) assert.equal(normalizePhone(bad), null, String(bad));
});

test('depositReason explains every smart-deposit outcome', () => {
  const svc = { price_paise: 30000, deposit_paise: 10000 };
  assert.equal(depositReason(0, { price_paise: 30000, deposit_paise: 0 }), 'Pay at the salon');
  assert.equal(depositReason(0, svc), 'No deposit needed');
  assert.equal(depositReason(5000, svc), 'Half deposit, thanks for coming back!');
  assert.equal(depositReason(10000, svc), 'A small deposit holds your slot');
  assert.equal(depositReason(20000, svc), 'Deposit is higher after a missed visit');
  assert.equal(depositReason(30000, svc), 'Full payment needed after missed visits');
});

test('toHttp maps named SQL errors and hides everything else', () => {
  assert.deepEqual(toHttp({ message: 'SLOT_TAKEN' }).status, 409);
  assert.equal(toHttp({ message: 'CUSTOMER_BLOCKED' }).status, 403);
  const unknown = toHttp({ message: 'duplicate key value violates unique constraint "x"' });
  assert.equal(unknown.status, 500);
  assert.equal(unknown.body.message, 'Something went wrong.');
  assert.doesNotMatch(JSON.stringify(unknown.body), /duplicate key/);
});

test('Razorpay signatures: right secret passes, anything else fails', () => {
  process.env.RAZORPAY_KEY_SECRET = 'key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'hook-secret';
  const sign = (secret, data) => createHmac('sha256', secret).update(data).digest('hex');

  assert.ok(checkoutSignatureOk('order_1', 'pay_1', sign('key-secret', 'order_1|pay_1')));
  assert.ok(!checkoutSignatureOk('order_1', 'pay_2', sign('key-secret', 'order_1|pay_1')));   // swapped payment
  assert.ok(!checkoutSignatureOk('order_1', 'pay_1', sign('hook-secret', 'order_1|pay_1')));  // wrong secret
  assert.ok(!checkoutSignatureOk('order_1', 'pay_1', undefined));

  const body = '{"event":"payment.captured","amount":30000}';
  assert.ok(webhookSignatureOk(body, sign('hook-secret', body)));
  assert.ok(!webhookSignatureOk(body.replace('30000', '3'), sign('hook-secret', body)));     // tampered body
  assert.ok(!webhookSignatureOk(body, 'short'));

  delete process.env.RAZORPAY_WEBHOOK_SECRET;                                                 // unset = always refuse
  assert.ok(!webhookSignatureOk(body, sign('', body)));
});

import { counterCode, counterCodeOk, codeExpiresAt, boardKey, boardKeyOk, maskName, queueLabel } from '../../lib/walkin.js';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-secret';

test('counter code: 4 digits, changes every 10 min, previous window still accepted', () => {
  const biz = '00000000-0000-0000-0000-000000000001';
  const t = Date.UTC(2026, 10, 17, 10, 3);           // 10:03 UTC, window 10:00-10:10
  const code = counterCode(biz, t);
  assert.match(code, /^\d{4}$/);
  assert.equal(counterCode(biz, t + 5 * 60000), code);   // same window
  assert.equal(codeExpiresAt(t).toISOString(), '2026-11-17T10:10:00.000Z');
  assert.ok(counterCodeOk(biz, code, t));
  assert.ok(counterCodeOk(biz, code, t + 10 * 60000));      // one window late: still fine
  assert.ok(!counterCodeOk(biz, code, t + 20 * 60000));     // two windows late: refused
  for (const bad of ['', '123', '12345', 'abcd', null, undefined, 1234]) assert.ok(!counterCodeOk(biz, bad, t), String(bad));
});

test('counter codes differ across salons and windows (no fixed code)', () => {
  const codes = new Set();
  for (let i = 0; i < 50; i++) codes.add(counterCode(`biz-${i}`, 0));
  for (let i = 0; i < 50; i++) codes.add(counterCode('biz-0', i * 600000));
  assert.ok(codes.size > 80);
});

test('no server secret: codes refuse to work instead of being guessable', () => {
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    assert.throws(() => counterCode('biz'), /not set/);
    assert.throws(() => boardKey('biz'), /not set/);
  } finally {
    process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
  }
});

test('board key: only the exact key opens the board', () => {
  const biz = '00000000-0000-0000-0000-000000000001';
  assert.ok(boardKeyOk(biz, boardKey(biz)));
  assert.ok(!boardKeyOk(biz, boardKey('00000000-0000-0000-0000-000000000002')));
  for (const bad of ['', undefined, null, 'x', boardKey(biz).slice(1)]) assert.ok(!boardKeyOk(biz, bad));
});

test('maskName and queueLabel', () => {
  assert.equal(maskName('Priya Sharma'), 'Priya S.');
  assert.equal(maskName('  priya  '), 'Priya');
  assert.equal(maskName('ravi kumar singh'), 'Ravi K.');
  assert.equal(maskName(''), '');
  assert.equal(queueLabel(7), 'W-07');
  assert.equal(queueLabel(123), 'W-123');
});
