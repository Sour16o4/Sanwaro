// API tests for /api/walkin and the queue board, against `next dev` + local Supabase.
//   npm run dev   (in another terminal)   then   npm run test:api
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { counterCode, boardKey } from '../../lib/walkin.js';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const DB = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error('API tests write data: local Supabase only.');

const db = new pg.Pool({ connectionString: DB });
const q = (sql, params) => db.query(sql, params).then((r) => r.rows);
const SLUG = 'api-walkin-salon';
const TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';   // Cloudflare's test token
let salonId, svc, staffIds;
let n = 0;
const newIp = () => `10.9.${Math.floor(++n / 250)}.${n % 250}`;
const newPhone = () => `91100${String(Date.now() % 1000).padStart(3, '0')}${String(++n).padStart(2, '0')}`;

before(async () => {
  await q(`delete from rate_events where key like 'walkin:%'`);
  await q('delete from bookings where business_id in (select id from businesses where slug = $1)', [SLUG]);
  await q('delete from businesses where slug = $1', [SLUG]);
  // salon clock reads about noon right now, so the queue always has room today
  const offset = 12 - new Date().getUTCHours();
  const tz = offset > 0 ? `Etc/GMT-${offset}` : offset < 0 ? `Etc/GMT+${-offset}` : 'Etc/GMT';
  [{ id: salonId }] = await q(`insert into businesses (name, slug, timezone) values ('Walk-in Salon', $1, $2) returning id`, [SLUG, tz]);
  staffIds = (await q(`insert into staff (business_id, name) select $1, unnest(array['Asha','Bina','Kiran']) returning id`, [salonId])).map((r) => r.id);
  [{ id: svc }] = await q(`insert into services (business_id, name, duration_min, price_paise, deposit_paise)
                           values ($1, 'Haircut', 30, 30000, 10000) returning id`, [salonId]);
  await q(`insert into staff_services (business_id, staff_id, service_id) select $1, unnest($2::uuid[]), $3`, [salonId, staffIds, svc]);
  await q(`insert into working_hours (business_id, staff_id, weekday, start_time, end_time)
           select $1, s, d, '06:00', '22:00' from unnest($2::uuid[]) s, generate_series(0, 6) d`, [salonId, staffIds]);
});

after(async () => {
  await q('delete from bookings where business_id = $1', [salonId]);
  await q('delete from businesses where id = $1', [salonId]);
  await q(`delete from rate_events where key like 'walkin:%'`);
  await db.end();
});

async function join(over = {}, ip = newIp()) {
  const res = await fetch(`${BASE}/api/walkin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ salon: SLUG, serviceId: svc, staffId: 'any', name: 'Priya Sharma', phone: newPhone(),
      code: counterCode(salonId), turnstileToken: TOKEN, website: '', ...over }),
  });
  return { status: res.status, body: await res.json() };
}
const walkins = () => q(`select id, staff_id, lower(slot) as start_at, status from bookings
                         where business_id = $1 and source = 'walkin' order by created_at, id`, [salonId]);

test('wrong counter code, honeypot, unknown service: refused, nothing stored', async () => {
  const wrong = String((Number(counterCode(salonId)) + 1) % 10000).padStart(4, '0');
  const a = await join({ code: wrong });
  assert.equal(a.status, 403);
  assert.equal(a.body.error, 'BAD_COUNTER_CODE');
  assert.equal((await join({ code: 'abcd' })).status, 403);
  assert.equal((await join({ website: 'spam' })).status, 400);
  assert.equal((await join({ serviceId: crypto.randomUUID() })).status, 404);
  assert.equal((await join({ turnstileToken: '' })).status, 403);
  assert.equal((await walkins()).length, 0);
});

test('join: number, stylist and wait time match the calendar row', async () => {
  const phone = newPhone();
  const a = await join({ phone });
  assert.equal(a.status, 200);
  assert.equal(a.body.number, 'W-01');
  const [row] = await walkins();
  assert.equal(row.id, a.body.bookingId);
  assert.equal(row.status, 'confirmed');
  assert.equal(new Date(a.body.startAt).getTime(), row.start_at.getTime());
  const expected = Math.max(0, Math.ceil((row.start_at.getTime() - Date.now()) / 60000));
  assert.ok(Math.abs(a.body.waitMinutes - expected) <= 1, `${a.body.waitMinutes} vs ${expected}`);
  const [{ name }] = await q('select name from staff where id = $1', [row.staff_id]);
  assert.equal(a.body.staffName, name);

  const again = await join({ phone });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'WALKIN_ALREADY_QUEUED');

  const b = await join();
  assert.equal(b.body.number, 'W-02');
});

test('15 walk-ins through the API at once: all placed, numbers unique, 0 overlaps', async () => {
  const before = (await walkins()).length;
  const results = await Promise.all(Array.from({ length: 15 }, () => join()));
  assert.deepEqual(results.map((r) => r.status), Array(15).fill(200));
  assert.equal(new Set(results.map((r) => r.body.number)).size, 15);
  assert.equal((await walkins()).length, before + 15);
  const [{ n: clashes }] = await q(
    `select count(*)::int as n from bookings a join bookings b
       on a.staff_id = b.staff_id and a.id < b.id and a.slot && b.slot
     where a.business_id = $1 and a.status in ('held','confirmed') and b.status in ('held','confirmed')`, [salonId]);
  assert.equal(clashes, 0);
});

test('board: needs the key; shows code, numbers and masked names only', async () => {
  // pages stream inside <Suspense>, so not-found arrives as the 404 page with status 200
  for (const k of ['', '0'.repeat(24), boardKey(salonId).slice(1)]) {
    const html = await (await fetch(`${BASE}/q/${SLUG}/board?k=${k}`)).text();
    assert.match(html, /could not be found/, `key "${k}"`);
    assert.ok(!html.includes('data-testid="counter-code"'), `key "${k}" leaked the code`);
  }
  const res = await fetch(`${BASE}/q/${SLUG}/board?k=${boardKey(salonId)}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes(counterCode(salonId)));
  assert.ok(html.includes('W-01'));
  assert.ok(html.includes('Priya S.'));
  assert.ok(!html.includes('Sharma'));
  assert.ok(!/911\d{7}/.test(html), 'no phone numbers on the board');
  assert.ok(!/http-equiv="refresh"/.test(html), 'no full-page reloads');
});

test('join page renders for a phone', async () => {
  const res = await fetch(`${BASE}/q/${SLUG}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Counter code/);
  assert.match(await (await fetch(`${BASE}/q/nope-nope`)).text(), /could not be found/);
});
