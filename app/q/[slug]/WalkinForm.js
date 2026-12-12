'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Script from 'next/script';
import { formatTime } from '@/lib/time';

export default function WalkinForm({ salon, siteKey }) {
  const [serviceId, setServiceId] = useState(salon.services[0].id);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const widget = useRef(null);
  const [ready, setReady] = useState(typeof window !== 'undefined' && Boolean(window.turnstile));

  useEffect(() => {
    if (!ready || !widget.current || widget.current.childElementCount) return;
    window.turnstile.render(widget.current, { sitekey: siteKey });
  }, [ready, siteKey]);

  const stylists = salon.staff.filter((p) => p.serviceIds.includes(serviceId));

  // onSubmit, not <form action>: React resets action forms, wiping what was typed after an error
  async function join(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    const res = await fetch('/api/walkin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        salon: salon.slug, serviceId, staffId: form.get('staff'), name: form.get('name'), phone: form.get('phone'),
        code: form.get('code'), website: form.get('website'), turnstileToken: form.get('cf-turnstile-response'),
      }),
    }).catch(() => null);   // offline: no response at all
    const body = res ? await res.json().catch(() => ({ message: 'Something went wrong.' }))
      : { message: 'No connection. Please try again.' };
    setBusy(false);
    if (res?.ok) { setResult(body); return; }
    setError(body.message);
    window.turnstile?.reset();   // tokens are single-use
  }

  if (result) {
    return (
      <section className="card space-y-3" aria-live="polite">
        <p className="hint">You’re in the queue</p>
        <p className="text-5xl font-semibold tracking-tight">{result.number}</p>
        <p className="text-lg">
          {result.waitMinutes > 0 ? <>About <b>{result.waitMinutes} min</b></> : <b>Now</b>}, with {result.staffName}
          <span className="hint"> ({formatTime(result.startAt, salon.timezone)})</span>
        </p>
        <p className="hint">Please stay nearby. If you’re not here 30 minutes after your time, your place is given away.</p>
        <Link className="btn-ghost inline-flex" href={`/booking/${result.manageToken}`}>View your place</Link>
      </section>
    );
  }

  return (
    <section className="card space-y-4">
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" onReady={() => setReady(true)} />
      <form onSubmit={join} className="space-y-4">
        <label className="label">Service
          <select className="input" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
            {salon.services.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.duration_min} min)</option>)}
          </select>
        </label>
        <label className="label">Stylist
          <select className="input" name="staff" defaultValue="any" key={serviceId}>
            <option value="any">First available</option>
            {stylists.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="label">Name
          <input className="input" name="name" autoComplete="name" required maxLength={80} />
        </label>
        <label className="label">Mobile number
          <input className="input" name="phone" type="tel" inputMode="numeric" autoComplete="tel" required placeholder="98765 43210" />
        </label>
        <label className="label">Counter code
          <input className="input font-mono tracking-widest" name="code" inputMode="numeric" pattern="\d{4}" maxLength={4}
            required autoComplete="off" placeholder="4 digits on the screen" />
        </label>
        {/* honeypot: hidden from people, bots fill it in */}
        <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="hidden" />
        <div ref={widget} />
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <button className="btn w-full" disabled={busy}>{busy ? 'Joining…' : 'Join the queue'}</button>
      </form>
    </section>
  );
}
