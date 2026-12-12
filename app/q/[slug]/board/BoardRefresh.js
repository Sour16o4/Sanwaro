'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

// Re-fetches the board data every 30 s without reloading the page (no flash).
export default function BoardRefresh() {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), 30000);
    return () => clearInterval(id);
  }, [router]);
  return null;
}
