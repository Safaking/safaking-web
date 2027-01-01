import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase-admin';
import { findOrderId, getCashfreeOrder, isPaidFor, verifyWebhookSignature } from '@/lib/cashfree';

export const runtime = 'nodejs';

/**
 * Cashfree telling us what happened, independently of the customer's browser.
 *
 * /checkout/verify only runs if the browser survives long enough to call it.
 * A dropped connection on a station platform, a closed tab, a phone that
 * died — Cashfree takes the money and this app never finds out, and a
 * customer who has paid has no order. That is the hole this closes, and it
 * matters more with Cashfree than it did with Razorpay: there is no signed
 * callback, so the browser was never the stronger witness anyway.
 *
 * Three things this is careful about.
 *
 * THE RAW BODY. The signature is over the timestamp concatenated with the
 * bytes as sent. Parsing and re-stringifying changes the whitespace and the
 * signature stops matching, which is the classic way this is got wrong — so
 * req.text() comes first and JSON.parse only after the check.
 *
 * THE WEBHOOK IS A NUDGE, NOT EVIDENCE. Even with a good signature, what is
 * acted on is a fresh read of the order from Cashfree. A signature proves
 * the message came from Cashfree; it does not prove the body still describes
 * the order, and the read costs one call.
 *
 * DOING IT TWICE MUST BE SAFE. Cashfree retries, and the browser may confirm
 * the same payment a second apart. The paid row is claimed with a conditional
 * update, so exactly one of them does the work.
 */
export async function POST(request: Request) {
  // Bytes first. Nothing may touch the body before the signature is checked.
  const rawBody = await request.text();
  const signature = request.headers.get('x-webhook-signature') ?? '';
  const timestamp = request.headers.get('x-webhook-timestamp') ?? '';

  if (!signature || !timestamp) {
    return NextResponse.json({ error: 'Unsigned.' }, { status: 400 });
  }

  let signed: boolean;
  try {
    signed = verifyWebhookSignature({ rawBody, signature, timestamp });
  } catch (error) {
    // Thrown only when the keys are missing. 500 so Cashfree retries once the
    // deployment is fixed, rather than the event being lost.
    console.error('[cashfree webhook] not configured', error);
    return NextResponse.json({ error: 'Webhook not configured.' }, { status: 500 });
  }

  if (!signed) {
    // 401, not 500: retrying will not help. Either it is not Cashfree or the
    // secret is wrong, and neither is fixed by sending it again.
    return NextResponse.json({ error: 'Bad signature.' }, { status: 401 });
  }

  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Unreadable body.' }, { status: 400 });
  }

  const orderId = findOrderId(event);
  if (!orderId) {
    // A signed webhook with no order id in any known place means either an
    // event we do not act on, or a payload shape that has moved again.
    // Logged loudly rather than shrugged at, because the second case looks
    // exactly like the first until somebody reads the logs.
    const type = (event as { type?: string })?.type ?? 'unknown';
    console.warn(`[cashfree webhook] no order id found in a "${type}" event — check the webhook version in the Cashfree dashboard if this repeats`);
    // Still 200: Cashfree must stop retrying something we will never act on.
    return NextResponse.json({ ok: true, ignored: type });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch (error) {
    console.error('[cashfree webhook]', error);
    return NextResponse.json({ error: 'Not configured.' }, { status: 500 });
  }

  const { data: payment } = await admin
    .from('payments')
    .select('id, order_id, rental_id, amount, status')
    .eq('provider', 'cashfree')
    .eq('provider_order_id', orderId)
    .maybeSingle();

  if (!payment) {
    // An order we never opened. Acknowledged so the retries stop, but logged,
    // because it should not happen and means something is adrift.
    console.error('[cashfree webhook] no payment row for order', orderId);
    return NextResponse.json({ ok: true, unknownOrder: true });
  }

  if (payment.status === 'paid') {
    return NextResponse.json({ ok: true, alreadyProcessed: true });
  }

  // Ask Cashfree rather than believe the body, and check the amount as well
  // as the status.
  let paid = false;
  try {
    const status = await getCashfreeOrder(orderId);
    paid = isPaidFor(status, Number(payment.amount) / 100);
  } catch (error) {
    console.error('[cashfree webhook] could not read the order', error);
    // 500 so Cashfree retries: the payment may be real and must not be lost
    // because their API was briefly unreachable.
    return NextResponse.json({ error: 'Could not confirm.' }, { status: 500 });
  }

  if (!paid) {
    return NextResponse.json({ ok: true, notPaid: true });
  }

  // The status flip is the claim. The browser's verify call and this webhook
  // both arrive for the same payment, and the check above is read-then-write:
  // two requests a millisecond apart both see 'created' and both pass.
  // Updating only where the row is not yet paid lets exactly one win, so the
  // stock is never taken twice for one order.
  const { data: claimed } = await admin
    .from('payments')
    .update({
      status: 'paid',
      provider_payment_id: orderId,
      verified_at: new Date().toISOString(),
    })
    .eq('id', payment.id)
    .neq('status', 'paid')
    .select('id');

  if (!claimed?.length) {
    return NextResponse.json({ ok: true, alreadyProcessed: true });
  }

  // From here the work is the same as a browser confirmation, and is done by
  // the same database functions rather than a second copy of the logic — a
  // fork here is how the webhook path and the browser path drift apart and
  // one of them quietly stops settling referrals.
  if (payment.rental_id) {
    await admin
      .from('rental_bookings')
      .update({ payment_status: 'advance_paid', provider_payment_id: orderId })
      .eq('id', payment.rental_id);
    return NextResponse.json({ ok: true, rentalId: payment.rental_id });
  }

  if (payment.order_id) {
    await admin
      .from('orders')
      .update({ payment_status: 'advance_paid', provider_payment_id: orderId })
      .eq('id', payment.order_id);

    const { error: referralErr } = await admin.rpc('settle_referral_for_order', {
      p_order_id: payment.order_id,
    });
    if (referralErr) console.error('Referral could not be settled:', referralErr.message);

    const { error: stockErr } = await admin.rpc('apply_order_stock', {
      p_order_id: payment.order_id,
    });
    if (stockErr) console.error('Stock could not be applied:', stockErr.message);
  }

  return NextResponse.json({ ok: true, settled: true });
}
