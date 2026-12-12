import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { getPublicSalon } from '@/lib/salon';
import WalkinForm from './WalkinForm';

export const metadata = { title: 'Join the queue · Sanwaro', robots: { index: false } };

// Opened from the QR code at the salon. Joining needs the code shown on the counter screen.
export default function QueuePage({ params }) {
  return (
    <main className="mx-auto w-full max-w-xl flex-1 px-4 py-8">
      <Suspense fallback={<p className="hint">Loading…</p>}><Queue params={params} /></Suspense>
    </main>
  );
}

async function Queue({ params }) {
  const { slug } = await params;
  await connection();
  const salon = await getPublicSalon(slug);
  if (!salon) notFound();
  return (
    <>
      <header className="mb-6">
        <p className="hint">{salon.name}</p>
        <h1 className="h1">Join the walk-in queue</h1>
      </header>
      {salon.services.length && salon.staff.length
        ? <WalkinForm salon={salon} siteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY} />
        : <p className="card">The queue isn’t open yet. Please ask at the counter.</p>}
    </>
  );
}
