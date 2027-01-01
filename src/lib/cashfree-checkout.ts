/**
 * Client half of the Cashfree flow.
 *
 * A REDIRECT, not a widget, and that is the design rather than a shortcut.
 *
 * Razorpay opens a panel over the page and resolves a promise; on Android
 * the app uses capacitor-razorpay to open a native sheet. Cashfree has no
 * Capacitor plugin, so following that shape would mean writing and
 * maintaining one. A hosted redirect works identically in a browser and in
 * the app's WebView, hands off to UPI apps the way the customer expects, and
 * is one code path instead of two.
 *
 * The cost is that this function never resolves. The page goes to Cashfree
 * and the customer comes back to /checkout/return, which is where the
 * payment is confirmed. Callers must not await a result and must not show a
 * success screen — there is nothing to show, because the page has left.
 */

/** Cashfree's own CDN. Their terms require it: a self-hosted copy of this
 *  script is outside their PCI scope. */
const SDK_URL = 'https://sdk.cashfree.com/js/v3/cashfree.js';

interface CashfreeInstance {
  checkout(options: {
    paymentSessionId: string;
    redirectTarget?: string;
  }): Promise<{ error?: { message?: string }; redirect?: boolean }>;
}

declare global {
  interface Window {
    Cashfree?: (config: { mode: 'sandbox' | 'production' }) => CashfreeInstance;
  }
}

function loadSdk(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined') return reject(new Error('Not in a browser.'));
    if (window.Cashfree) return resolve();

    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SDK_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Payment page failed to load.')));
      return;
    }

    const script = document.createElement('script');
    script.src = SDK_URL;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () =>
      reject(new Error('Payment page failed to load. Check your connection and try again.'));
    document.head.appendChild(script);
  });
}

/**
 * Sends the customer to Cashfree to pay.
 *
 * Does not return on success — the browser navigates away. It throws only
 * when the handover itself failed, which is the one case where the caller
 * still has a page to show a message on.
 */
export async function payWithCashfree(params: {
  paymentSessionId: string;
  /** Must match the keys in use. Sandbox keys against production fail. */
  mode?: 'sandbox' | 'production';
}): Promise<never> {
  await loadSdk();

  const factory = window.Cashfree;
  if (!factory) throw new Error('Payment page failed to load. Please try again.');

  const cashfree = factory({ mode: params.mode ?? 'sandbox' });

  const result = await cashfree.checkout({
    paymentSessionId: params.paymentSessionId,
    // The same frame, so the app's WebView follows it like any navigation.
    redirectTarget: '_self',
  });

  if (result?.error) {
    throw new Error(result.error.message ?? 'Could not open the payment page.');
  }

  // Redirecting. Nothing after this runs, and the promise is deliberately
  // left hanging rather than resolved: resolving would let a caller think
  // the payment is done and show a success screen over a page that is on
  // its way to Cashfree.
  return new Promise<never>(() => {});
}
