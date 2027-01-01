'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

/**
 * Where Cashfree sends the customer back to.
 *
 * With a redirect checkout this page IS the confirmation step — the cart
 * drawer that started the payment is long gone. It reads the order id from
 * the URL, asks our server whether the money actually arrived, and sends
 * the customer on.
 *
 * It never trusts the URL. A customer can type ?order_id=anything; the
 * answer comes from /api/checkout/verify, which reads the order back from
 * Cashfree server to server.
 *
 * It also retries once. The customer can land here a moment before
 * Cashfree has finished settling, and "payment failed" shown to somebody
 * whose money has left their account is the worst thing this page could do.
 */
function ReturnInner() {
  const params = useSearchParams();
  const router = useRouter();
  const orderId = params.get('order_id');
  const [state, setState] = useState<'checking' | 'paid' | 'unpaid' | 'error'>('checking');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!orderId) {
      setState('error');
      setMessage('We could not tell which order this was. Please check My Bookings.');
      return;
    }

    let cancelled = false;

    const confirm = async (attempt: number): Promise<void> => {
      try {
        const res = await fetch('/api/checkout/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cashfree_order_id: orderId }),
        });
        const json = await res.json();
        if (cancelled) return;

        if (res.ok && json.success) {
          setState('paid');
          setMessage(json.warning ?? '');
          setTimeout(() => router.replace('/orders'), 1800);
          return;
        }

        // 503 is "we could not reach Cashfree", not "you did not pay".
        // Worth one more try before telling somebody their payment failed.
        if (attempt === 0 && (res.status === 503 || res.status >= 500)) {
          setTimeout(() => confirm(1), 2500);
          return;
        }

        setState('unpaid');
        setMessage(json.error ?? 'This payment did not go through. Nothing has been charged.');
      } catch {
        if (cancelled) return;
        if (attempt === 0) {
          setTimeout(() => confirm(1), 2500);
          return;
        }
        setState('error');
        setMessage('We could not confirm this payment just now. Please check My Bookings in a minute — do not pay again.');
      }
    };

    confirm(0);
    return () => {
      cancelled = true;
    };
  }, [orderId, router]);

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center px-6 text-center">
      {state === 'checking' && (
        <>
          <div className="size-10 animate-spin rounded-full border-2 border-[#4A0E1A] border-t-transparent" />
          <h1 className="mt-5 text-lg font-bold">भुगतान जाँच रहे हैं…</h1>
          <p className="mt-1 text-sm opacity-70">
            Confirming your payment. Please do not close this page or pay again.
          </p>
        </>
      )}

      {state === 'paid' && (
        <>
          <h1 className="text-lg font-bold text-emerald-700">भुगतान मिल गया — धन्यवाद!</h1>
          <p className="mt-1 text-sm opacity-70">
            {message || 'Payment received. Taking you to your bookings…'}
          </p>
        </>
      )}

      {(state === 'unpaid' || state === 'error') && (
        <>
          <h1 className="text-lg font-bold text-rose-700">
            {state === 'unpaid' ? 'भुगतान पूरा नहीं हुआ' : 'अभी पुष्टि नहीं हो पाई'}
          </h1>
          <p className="mt-1 text-sm opacity-70">{message}</p>
          <button
            type="button"
            onClick={() => router.replace('/orders')}
            className="mt-5 rounded-xl bg-[#4A0E1A] px-5 py-2.5 text-sm font-bold text-white"
          >
            My Bookings देखें
          </button>
        </>
      )}
    </main>
  );
}

export default function CheckoutReturnPage() {
  // useSearchParams needs a Suspense boundary to prerender.
  return (
    <Suspense fallback={null}>
      <ReturnInner />
    </Suspense>
  );
}
