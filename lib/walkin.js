import { createHmac, timingSafeEqual } from 'node:crypto';

// Walk-in counter code: 4 digits shown on the in-salon board, changing every
// 10 minutes, so people can't join the queue from home. Derived (HMAC) from a
// server secret, so nothing is stored. The previous code still works for one
// window, so someone typing at the turnover isn't turned away.
const WINDOW_MS = 10 * 60 * 1000;
// fail closed: an empty key would make every code (and board key) guessable
const secret = () => {
  const s = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!s) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
  return s;
};
const mac = (data) => createHmac('sha256', secret()).update(data).digest();

export function counterCode(businessId, now = Date.now()) {
  const n = mac(`counter:${businessId}:${Math.floor(now / WINDOW_MS)}`).readUInt32BE(0) % 10000;
  return String(n).padStart(4, '0');
}

export const codeExpiresAt = (now = Date.now()) => new Date((Math.floor(now / WINDOW_MS) + 1) * WINDOW_MS);

export function counterCodeOk(businessId, code, now = Date.now()) {
  if (!/^\d{4}$/.test(String(code ?? ''))) return false;
  return [now, now - WINDOW_MS].some((t) => counterCode(businessId, t) === code);
}

// The board shows the live code, so its link carries a key only the owner sees.
export const boardKey = (businessId) => mac(`board:${businessId}`).toString('hex').slice(0, 24);

export function boardKeyOk(businessId, key) {
  const want = Buffer.from(boardKey(businessId));
  const got = Buffer.from(String(key ?? ''));
  return got.length === want.length && timingSafeEqual(got, want);
}

// 'Priya Sharma' -> 'Priya S.', 'priya' -> 'Priya'. The board is on a screen in public.
export function maskName(name) {
  const [first = '', last = ''] = String(name ?? '').trim().split(/\s+/);
  const cap = first.charAt(0).toUpperCase() + first.slice(1, 12);
  return last ? `${cap} ${last.charAt(0).toUpperCase()}.` : cap;
}

// Queue number for the day: W-01, W-02, ... in joining order.
export const queueLabel = (n) => `W-${String(n).padStart(2, '0')}`;
