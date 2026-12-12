import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { admin } from '@/lib/supabase/admin';
import { todaysWalkins } from '@/lib/bookings';
import { boardKeyOk, counterCode, codeExpiresAt, maskName, queueLabel } from '@/lib/walkin';
import { formatTime } from '@/lib/time';
import BoardRefresh from './BoardRefresh';

export const metadata = { title: 'Queue board · Sanwaro', robots: { index: false } };

// The screen at the counter: today's queue and the code to join it.
// The link carries a key from the dashboard, because the code must not be visible from home.
export default function BoardPage({ params, searchParams }) {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
      {/* new joiners every 30 s; the code changes every 10 min */}
      <BoardRefresh />
      <Suspense fallback={<p className="hint">Loading…</p>}><Board params={params} searchParams={searchParams} /></Suspense>
    </main>
  );
}

async function Board({ params, searchParams }) {
  const [{ slug }, { k }] = await Promise.all([params, searchParams]);
  await connection();
  const { data: salon } = await admin.from('businesses').select('id, name, slug, timezone').eq('slug', slug).maybeSingle();
  if (!salon || !boardKeyOk(salon.id, k)) notFound();

  const now = new Date();
  const waiting = (await todaysWalkins(admin, salon))
    .filter((w) => w.status === 'confirmed' && !w.started_at);
  const tz = salon.timezone;

  return (
    <div className="space-y-8">
      <header className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <p className="hint">{salon.name}</p>
          <h1 className="h1">Walk-in queue</h1>
          <p className="mt-1">Scan the QR poster or open <span className="font-mono">/q/{salon.slug}</span></p>
        </div>
        <div className="card text-center">
          <p className="hint">Counter code</p>
          <p className="font-mono text-6xl font-semibold tracking-widest" data-testid="counter-code">{counterCode(salon.id)}</p>
          <p className="hint">changes at {formatTime(codeExpiresAt(), tz)}</p>
        </div>
      </header>

      {waiting.length ? (
        <table className="w-full text-left text-2xl">
          <thead className="hint text-base"><tr><th className="py-2">No.</th><th>Name</th><th>Stylist</th><th>Time</th></tr></thead>
          <tbody>
            {waiting.map((w) => (
              <tr key={w.id} className="border-t border-line">
                <td className="py-3 font-mono font-semibold">{queueLabel(w.number)}</td>
                <td>{maskName(w.booked_name)}</td>
                <td>{w.staff.name}</td>
                <td>{w.start <= now ? 'Now' : formatTime(w.start, tz)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="card text-xl">No one waiting. Join now!</p>}
    </div>
  );
}
