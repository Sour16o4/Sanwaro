import { WalkinBody } from '@/lib/validation';
import { getSalonRef } from '@/lib/salon';
import { allow, clientIp } from '@/lib/rate-limit';
import { verifyTurnstile } from '@/lib/turnstile';
import { counterCodeOk, queueLabel } from '@/lib/walkin';
import { todaysWalkins } from '@/lib/bookings';
import { admin } from '@/lib/supabase/admin';
import { fail, json, toHttp } from '@/lib/errors';

// POST /api/walkin: join today's queue from the QR page. The counter code proves
// the person is at the salon; the database picks the earliest real gap.
export async function POST(request) {
  const raw = await request.json().catch(() => null);
  const b = WalkinBody.safeParse(raw ?? {});
  if (!b.success) {
    const phoneIssue = b.error.issues.find((i) => i.path[0] === 'phone');
    return fail(400, 'BAD_REQUEST', phoneIssue?.message ?? 'Please check your details.');
  }
  const d = b.data;
  const ip = clientIp(request);

  if (d.website) return fail(400, 'BAD_REQUEST', 'Please check your details.');   // honeypot: store nothing
  if (!(await verifyTurnstile(d.turnstileToken, ip))) {
    return fail(403, 'TURNSTILE_FAILED', 'Please complete the check and try again.');
  }

  try {
    // phone + IP limits first, so guessing the counter code is rate limited too
    if (!(await allow(`walkin:phone:${d.phone}`, 3, 3600)) || !(await allow(`walkin:ip:${ip}`, 30, 3600))) {
      return fail(429, 'RATE_LIMITED', 'Too many attempts. Try again later.');
    }
    const salon = await getSalonRef(d.salon);
    if (!salon) return fail(404, 'BUSINESS_NOT_FOUND', 'Not found.');
    if (!counterCodeOk(salon.id, d.code)) {
      return fail(403, 'BAD_COUNTER_CODE', 'That code doesn’t match. Check the screen at the counter.');
    }

    const { data, error } = await admin.rpc('join_walkin_queue', {
      p_business: salon.id, p_service: d.serviceId, p_customer_name: d.name, p_phone: d.phone,
      p_staff: d.staffId === 'any' ? null : d.staffId,
    });
    if (error) {
      const { status, body } = toHttp(error);
      if (status === 500) console.error('POST /api/walkin', error);
      return json(status, body);
    }
    const w = data[0];
    return json(200, {
      bookingId: w.booking_id,
      number: queueLabel((await todaysWalkins(admin, salon)).find((x) => x.id === w.booking_id).number),
      staffName: w.staff_name,
      startAt: w.start_at,
      waitMinutes: w.wait_minutes,
      manageToken: w.manage_token,
    });
  } catch (error) {
    console.error('POST /api/walkin', error);
    return fail(500, 'INTERNAL', 'Something went wrong.');
  }
}

