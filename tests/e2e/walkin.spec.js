// Phase 6 "done when": a walk-in on a phone-sized screen gets a wait time that
// matches the calendar; the owner starts / releases walk-ins from the dashboard.
import { test, expect, devices } from '@playwright/test';
import pg from 'pg';

const DB = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const OWNER = 'owner3@sanwaro.test';
const SLUG = 'e2e-walkin-salon';
let db, salonId;

test.use({ ...devices['Pixel 7'] });   // phone-sized, Chromium

test.beforeAll(async () => {
  if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error('E2E resets data: local Supabase only.');
  db = new pg.Client(DB);
  await db.connect();
  const mine = `select business_id from memberships m join auth.users u on u.id = m.user_id where u.email = '${OWNER}'`;
  await db.query(`delete from bookings where business_id in (${mine}) or business_id in (select id from businesses where slug = $1)`, [SLUG]);
  await db.query(`delete from businesses where id in (${mine}) or slug = $1`, [SLUG]);
  await db.query(`delete from rate_events where key like 'walkin:%'`);

  // salon clock reads about noon right now, so the queue has room today
  const offset = 12 - new Date().getUTCHours();
  const tz = offset > 0 ? `Etc/GMT-${offset}` : offset < 0 ? `Etc/GMT+${-offset}` : 'Etc/GMT';
  ({ rows: [{ id: salonId }] } = await db.query(
    `insert into businesses (name, slug, timezone) values ('Walk-in Salon', $1, $2) returning id`, [SLUG, tz]));
  await db.query(`insert into memberships (user_id, business_id, role) select id, $1, 'owner' from auth.users where email = $2`, [salonId, OWNER]);
  const { rows: [{ id: staff }] } = await db.query(`insert into staff (business_id, name) values ($1, 'Asha') returning id`, [salonId]);
  const { rows: [{ id: service }] } = await db.query(
    `insert into services (business_id, name, duration_min, price_paise) values ($1, 'Haircut', 30, 30000) returning id`, [salonId]);
  await db.query(`insert into staff_services (business_id, staff_id, service_id) values ($1, $2, $3)`, [salonId, staff, service]);
  await db.query(`insert into working_hours (business_id, staff_id, weekday, start_time, end_time)
                  select $1, $2, d, '06:00', '22:00' from generate_series(0, 6) d`, [salonId, staff]);
  // Asha is busy for the next 45 minutes, so the walk-in has a real wait
  const { rows: [c] } = await db.query(`insert into customers (business_id, name, phone) values ($1, 'Busy Now', '9822222221') returning id`, [salonId]);
  await db.query(`insert into bookings (business_id, staff_id, service_id, customer_id, slot, status, source, booked_name)
    values ($1, $2, $3, $4, tstzrange(now() - interval '15 minutes', now() + interval '45 minutes'), 'confirmed', 'manual', 'Busy Now')`,
  [salonId, staff, service, c.id]);
});

test.afterAll(async () => {
  await db.query(`delete from bookings where business_id = $1`, [salonId]);
  await db.query(`delete from businesses where id = $1`, [salonId]);
  await db.end();
});

test('walk-in joins on a phone, owner starts one and releases another', async ({ page, context }) => {
  test.setTimeout(90000);
  // owner opens the counter screen from the dashboard
  await page.goto('/login');
  await page.getByLabel('Email').fill(OWNER);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  const boardHref = await page.getByRole('link', { name: /counter screen/ }).getAttribute('href');

  const board = await context.newPage();
  await board.goto(boardHref);
  await expect.soft(board.getByText('Scan the QR poster')).toBeVisible();   // the screen itself has no QR code
  const code = (await board.getByTestId('counter-code').textContent()).trim();
  expect(code).toMatch(/^\d{4}$/);

  // customer on a phone (no login)
  const phone = await context.browser().newContext({ ...devices['Pixel 7'] });
  const customer = await phone.newPage();
  await customer.goto(`/q/${SLUG}`);
  await customer.getByLabel('Name').fill('Ritu Verma');
  await customer.getByLabel('Mobile number').fill('98222 22222');
  await customer.getByLabel('Counter code').fill(code === '0000' ? '0001' : '0000');
  await expect(customer.locator('input[name="cf-turnstile-response"]')).not.toHaveValue('', { timeout: 15000 });
  await customer.getByRole('button', { name: 'Join the queue' }).click();
  await expect(customer.getByText('That code doesn’t match')).toBeVisible();

  await customer.getByLabel('Counter code').fill(code);
  await expect(customer.locator('input[name="cf-turnstile-response"]')).not.toHaveValue('', { timeout: 15000 });
  await customer.getByRole('button', { name: 'Join the queue' }).click();
  await expect(customer.getByText('W-01')).toBeVisible();

  // the wait shown = the walk-in's real start in the calendar (after Busy Now ends)
  const { rows: [w] } = await db.query(
    `select lower(slot) as start_at, upper(slot) as end_at from bookings where business_id = $1 and source = 'walkin'`, [salonId]);
  const wait = Number((await customer.getByText(/About \d+ min/).textContent()).match(/(\d+) min/)[1]);
  const expected = Math.ceil((w.start_at.getTime() - Date.now()) / 60000);
  expect(Math.abs(wait - expected)).toBeLessThanOrEqual(1);
  expect(wait).toBeGreaterThanOrEqual(44);
  const scroll = await customer.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(scroll).toBeLessThanOrEqual(0);   // no sideways scrolling on the phone
  await phone.close();

  // board lists the walk-in with a masked name
  await board.reload();
  await expect(board.getByRole('cell', { name: 'W-01' })).toBeVisible();
  await expect(board.getByRole('cell', { name: 'Ritu V.' })).toBeVisible();
  await expect(board.getByText('Verma')).toHaveCount(0);

  // a second walk-in whose time was 15 minutes ago and who never sat down (on Bina)
  const { rows: [{ id: bina }] } = await db.query(`insert into staff (business_id, name) values ($1, 'Bina') returning id`, [salonId]);
  const { rows: [c2] } = await db.query(`insert into customers (business_id, name, phone) values ($1, 'Gone Guy', '9822222223') returning id`, [salonId]);
  await db.query(`insert into bookings (business_id, staff_id, service_id, customer_id, slot, status, source, booked_name)
    select $1, $2, id, $3, tstzrange(now() - interval '15 minutes', now() + interval '15 minutes'), 'confirmed', 'walkin', 'Gone Guy'
    from services where business_id = $1`, [salonId, bina, c2.id]);

  await page.reload();
  const ritu = page.locator('li', { hasText: 'Ritu Verma' });
  await expect(ritu.getByText('Walk-in')).toBeVisible();
  // Asha is still busy, so starting early is refused and Ritu keeps waiting
  await ritu.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByText('still has a booking')).toBeVisible();
  await expect(ritu.getByRole('button', { name: 'Start' })).toBeVisible();

  // Asha finishes early: the start moves the walk-in to now, so the calendar shows Asha busy
  await page.locator('li', { hasText: 'Busy Now' }).getByRole('button', { name: 'Completed' }).click();
  await expect(page.getByText('Marked completed.')).toBeVisible();
  await ritu.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByText('Started.')).toBeVisible();
  await expect(ritu.getByText('in the chair')).toBeVisible();
  await expect(ritu.getByRole('button', { name: 'Start' })).toHaveCount(0);
  await expect(ritu.getByRole('button', { name: 'Completed' })).toBeVisible();   // not left with no buttons
  const { rows: [moved] } = await db.query(
    `select lower(slot) <= now() as begun, extract(epoch from upper(slot) - lower(slot))::int / 60 as minutes
       from bookings where business_id = $1 and booked_name = 'Ritu Verma'`, [salonId]);
  expect(moved.begun).toBe(true);
  expect(moved.minutes).toBe(Math.round((w.end_at - w.start_at) / 60000));   // same length

  const gone = page.locator('li', { hasText: 'Gone Guy' });
  await expect(gone.getByText('Not here? 10+ min late')).toBeVisible();
  await expect(gone.getByRole('button', { name: 'No-show' })).toHaveCount(0);
  await gone.getByRole('button', { name: 'Left' }).click();
  await expect(page.getByText('Booking cancelled.')).toBeVisible();
  const { rows: [g] } = await db.query(`select b.status, c.no_show_count from bookings b join customers c on c.id = b.customer_id
                                        where c.phone = '9822222223'`);
  expect(g).toEqual({ status: 'cancelled', no_show_count: 0 });   // freed, no penalty

  // started and departed walk-ins leave the board
  await board.reload();
  await expect(board.getByText('No one waiting')).toBeVisible();

  // the board updates itself in the background: a new walk-in appears, with no page reload
  let reloads = 0;
  board.on('load', () => reloads++);
  const { rows: [svc] } = await db.query(`select id from services where business_id = $1`, [salonId]);
  await db.query(`select * from join_walkin_queue($1, $2, 'Neel Shah', '9822222224')`, [salonId, svc.id]);
  await expect(board.getByRole('cell', { name: 'Neel S.' })).toBeVisible({ timeout: 35000 });
  expect(reloads).toBe(0);
});

test('a dropped connection does not leave the join button stuck', async ({ page }) => {
  await page.route('**/api/walkin', (route) => route.abort());
  await page.goto(`/q/${SLUG}`);
  await page.getByLabel('Name').fill('Ritu Verma');
  await page.getByLabel('Mobile number').fill('9822222225');
  await page.getByLabel('Counter code').fill('1234');
  await page.getByRole('button', { name: 'Join the queue' }).click();
  await expect(page.getByText('No connection')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Join the queue' })).toBeEnabled();
  await expect(page.getByLabel('Name')).toHaveValue('Ritu Verma');
});
