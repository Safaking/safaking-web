import crypto from 'node:crypto';

/**
 * Cashfree Payment Gateway helpers. SERVER ONLY — this module reads the
 * client secret.
 *
 * Shaped to mirror lib/razorpay.ts so the routes change as little as
 * possible, but the two gateways are NOT interchangeable and three
 * differences will bite anybody who assumes they are.
 *
 *  1. AMOUNTS ARE RUPEES, NOT PAISE. Razorpay takes 35282 for ₹352.82;
 *     Cashfree takes 352.82. Hand Cashfree a paise figure and the customer
 *     is charged a hundred times the bill. There is a guard below and it is
 *     deliberately loud.
 *
 *  2. THERE IS NO CALLBACK SIGNATURE TO VERIFY. Razorpay's browser returns
 *     order_id, payment_id and a signature you check. Cashfree returns
 *     nothing you can trust — you confirm by asking Cashfree what the order
 *     is worth, server to server. Anything the browser says is a hint.
 *
 *  3. REFUNDS ARE ASYNCHRONOUS. Razorpay answers with a refund that is
 *     already processed; Cashfree answers PENDING and settles later, so a
 *     refund screen that waits for SUCCESS will hang.
 *
 * Like the Razorpay helper, this calls the REST API directly rather than
 * pulling in the SDK: it is four calls and an HMAC.
 */

/** Pinned. Cashfree dates its API and an unpinned call drifts under you. */
const API_VERSION = '2026-01-01';

const SANDBOX = 'https://sandbox.cashfree.com/pg';
const PRODUCTION = 'https://api.cashfree.com/pg';

/**
 * Sandbox unless CASHFREE_ENV says production, so the unset case is the safe
 * one. Getting this backwards means test keys against the live endpoint, or
 * worse, real money in a test run.
 */
function apiRoot(): string {
  return process.env.CASHFREE_ENV?.trim().toLowerCase() === 'production' ? PRODUCTION : SANDBOX;
}

export function isProduction(): boolean {
  return apiRoot() === PRODUCTION;
}

function credentials() {
  const clientId = process.env.CASHFREE_CLIENT_ID;
  const clientSecret = process.env.CASHFREE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error(
      'Missing CASHFREE_CLIENT_ID / CASHFREE_CLIENT_SECRET. Add them to ' +
        '.env.local from Cashfree Dashboard -> Developers -> API Keys. Keep ' +
        'CASHFREE_ENV unset (or "sandbox") until you are ready to take live ' +
        'payments.'
    );
  }
  return { clientId, clientSecret };
}

/** Configured at all? For a route that should degrade rather than throw. */
export function cashfreeConfigured(): boolean {
  return Boolean(process.env.CASHFREE_CLIENT_ID && process.env.CASHFREE_CLIENT_SECRET);
}

function headers(extra: Record<string, string> = {}) {
  const { clientId, clientSecret } = credentials();
  return {
    'Content-Type': 'application/json',
    'x-api-version': API_VERSION,
    'x-client-id': clientId,
    'x-client-secret': clientSecret,
    ...extra,
  };
}

/**
 * Rupees, to two decimals, with the paise mistake caught loudly.
 *
 * Nothing in this shop sells for over ₹10,00,000, so a figure that large is
 * almost certainly paise that went through toPaise on the way here. Better a
 * failed checkout than a customer charged a hundred times over, and better a
 * thrown error than a silent divide that would be wrong the one time the
 * guess is wrong.
 */
export function toRupees(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }
  if (amount > 1_000_000) {
    throw new Error(
      `Amount ${amount} looks like paise. Cashfree takes rupees — pass 352.82, not 35282.`
    );
  }
  return Math.round(amount * 100) / 100;
}

export interface CashfreeOrder {
  /** Ours, echoed back. The handle for everything afterwards. */
  order_id: string;
  /** What the browser checkout needs. Short-lived; never store it. */
  payment_session_id: string;
  order_status: string;
  order_amount: number;
  order_currency: string;
}

/**
 * Opens an order and returns the session the browser checks out with.
 *
 * `orderId` is ours, not Cashfree's — it is the idempotency handle and the
 * only thing tying a payment back to a booking, so it must be unique and it
 * must be something this app can find again.
 */
export async function createCashfreeOrder(params: {
  orderId: string;
  amountRupees: number;
  customer: { id: string; phone: string; name?: string; email?: string };
  returnUrl?: string;
  note?: string;
}): Promise<CashfreeOrder> {
  const amount = toRupees(params.amountRupees);

  const res = await fetch(`${apiRoot()}/orders`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      order_id: params.orderId,
      order_amount: amount,
      order_currency: 'INR',
      customer_details: {
        customer_id: params.customer.id,
        // Cashfree requires a phone. A shop always has one; a placeholder
        // here would mean a real customer gets somebody else's receipt.
        customer_phone: params.customer.phone,
        ...(params.customer.name ? { customer_name: params.customer.name } : {}),
        ...(params.customer.email ? { customer_email: params.customer.email } : {}),
      },
      ...(params.returnUrl ? { order_meta: { return_url: params.returnUrl } } : {}),
      ...(params.note ? { order_note: params.note.slice(0, 200) } : {}),
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `Cashfree order creation failed: ${body?.message ?? body?.error_description ?? res.statusText}`
    );
  }
  return body as CashfreeOrder;
}

export interface CashfreeOrderStatus {
  order_id: string;
  /** ACTIVE (not paid yet), PAID, EXPIRED, TERMINATED. */
  order_status: string;
  order_amount: number;
}

/**
 * What Cashfree says this order is worth. THIS is the verification step.
 *
 * Razorpay's equivalent is checking an HMAC the browser handed over.
 * Cashfree has no such signature, so the only honest answer comes from
 * asking Cashfree directly — and that is stronger, not weaker: a forged
 * callback cannot survive a server-to-server read.
 *
 * Callers must check BOTH that order_status is PAID and that order_amount
 * matches what was owed. A paid order for ₹1 is still a paid order.
 */
export async function getCashfreeOrder(orderId: string): Promise<CashfreeOrderStatus> {
  const res = await fetch(`${apiRoot()}/orders/${encodeURIComponent(orderId)}`, {
    method: 'GET',
    headers: headers(),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `Could not read Cashfree order ${orderId}: ${body?.message ?? res.statusText}`
    );
  }
  return body as CashfreeOrderStatus;
}

/** Did this order actually get paid, for this amount? */
export function isPaidFor(status: CashfreeOrderStatus, expectedRupees: number): boolean {
  if (status.order_status !== 'PAID') return false;
  // Paise-level tolerance, because the amount makes a round trip through
  // Cashfree's JSON and a float comparison on money is its own bug.
  return Math.abs(Number(status.order_amount) - toRupees(expectedRupees)) < 0.01;
}

/**
 * Checks a webhook really came from Cashfree.
 *
 * The signature is base64(HMAC-SHA256(timestamp + rawBody, clientSecret)),
 * sent in x-webhook-signature with the timestamp in x-webhook-timestamp.
 *
 * `rawBody` must be the bytes as received. Parsing and re-stringifying
 * changes the whitespace and the signature stops matching — the classic way
 * this is got wrong, and the reason the route must read req.text() before
 * anything touches the body.
 */
export function verifyWebhookSignature(params: {
  rawBody: string;
  signature: string;
  timestamp: string;
}): boolean {
  const { clientSecret } = credentials();

  const expected = crypto
    .createHmac('sha256', clientSecret)
    .update(params.timestamp + params.rawBody)
    .digest('base64');

  const received = params.signature ?? '';
  // timingSafeEqual throws on a length mismatch, which is itself the answer.
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

export interface CashfreeRefund {
  refund_id: string;
  /** PENDING at first. SUCCESS, CANCELLED or ONHOLD later. */
  refund_status: string;
  refund_amount: number;
}

/**
 * Refunds part or all of a paid order.
 *
 * Two things differ from Razorpay and both matter to the screen calling it.
 *
 * It is ASYNCHRONOUS: a successful call answers PENDING, not done. Anything
 * that waits for SUCCESS before telling the customer will appear to hang,
 * and anything that reports "refunded" on PENDING is lying slightly. Say
 * "refund started".
 *
 * There is a SIX MONTH WINDOW from the original payment. Older than that and
 * Cashfree refuses, so a cancellation on a year-old booking has to be settled
 * some other way.
 *
 * `refundId` is ours and is the idempotency handle: the same id twice returns
 * the first refund rather than making a second one, which is the behaviour
 * worth having on a button somebody can double-tap.
 */
export async function refundCashfreePayment(params: {
  orderId: string;
  refundId: string;
  amountRupees: number;
  note?: string;
}): Promise<CashfreeRefund> {
  const amount = toRupees(params.amountRupees);

  const res = await fetch(`${apiRoot()}/orders/${encodeURIComponent(params.orderId)}/refunds`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      refund_id: params.refundId,
      refund_amount: amount,
      refund_speed: 'STANDARD',
      ...(params.note ? { refund_note: params.note.slice(0, 200) } : {}),
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Cashfree refund failed: ${body?.message ?? res.statusText}`);
  }
  return body as CashfreeRefund;
}

/**
 * The order id, wherever this webhook version happens to put it.
 *
 * Cashfree's dashboard makes you choose a webhook version — 2022-09-01,
 * 2023-08-01, 2025-01-01 — separately from the REST API version, and they
 * have moved this field between releases. Reading one fixed path means a
 * dropdown somebody picked once silently turns the safety net off: the
 * webhook would answer 200 "ignored" for ever and nobody would look, right
 * up until a customer pays and closes the tab.
 *
 * Only the id is taken from the body. Whether it is paid, and for how much,
 * still comes from a server-to-server read — so being generous about where
 * to find an identifier costs nothing in trust.
 */
export function findOrderId(event: unknown): string | undefined {
  const root = event as Record<string, unknown> | null;
  const data = root?.data as Record<string, unknown> | undefined;
  const order = data?.order as Record<string, unknown> | undefined;

  const candidates = [
    order?.order_id,
    order?.orderId,
    data?.order_id,
    (data?.payment as Record<string, unknown> | undefined)?.order_id,
    root?.order_id,
  ];

  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return undefined;
}
