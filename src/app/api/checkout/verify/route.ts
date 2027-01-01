import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase-admin';
import { verifyPaymentSignature } from '@/lib/razorpay';
import { getCashfreeOrder, isPaidFor } from '@/lib/cashfree';

export const runtime = 'nodejs';

interface VerifyBody {
  /** Razorpay's three. */
  razorpay_order_id?: string;
  razorpay_payment_id?: string;
  razorpay_signature?: string;
  /** Cashfree's one — our own order id, which is all it needs. */
  cashfree_order_id?: string;
}

/**
 * Confirms a Razorpay payment.
 *
 * The signature is the whole security model here: the browser reports success,
 * and only an HMAC that could have been produced by our key secret makes that
 * report believable. An unsigned or mis-signed call marks the payment failed.
 */
export async function POST(request: Request) {
  let body: VerifyBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Malformed request body.' }, { status: 400 });
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, cashfree_order_id } = body;

  // Which gateway is being confirmed is decided by what arrived, not by the
  // current setting: a Razorpay payment started before the switch must still
  // be confirmable after it, or whoever was mid-checkout loses their money.
  const provider: 'razorpay' | 'cashfree' = cashfree_order_id ? 'cashfree' : 'razorpay';

  if (provider === 'razorpay' && (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature)) {
    return NextResponse.json({ error: 'Incomplete payment confirmation.' }, { status: 400 });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch (error) {
    console.error('[verify]', error);
    return NextResponse.json(
      { error: 'Payments are not configured. Contact us with your payment id before retrying.' },
      { status: 503 }
    );
  }

  // `*` rather than a column list: `purpose` arrived with supabase/040.
  const lookup = admin.from('payments').select('*');
  const { data: payment } =
    provider === 'cashfree'
      ? await lookup.eq('provider', 'cashfree').eq('provider_order_id', cashfree_order_id!).maybeSingle()
      : await lookup.eq('razorpay_order_id', razorpay_order_id!).maybeSingle();

  if (!payment) {
    return NextResponse.json({ error: 'Unknown payment reference.' }, { status: 404 });
  }

  // Replay of an already-verified payment: succeed without touching stock again.
  if (payment.status === 'paid') {
    return NextResponse.json({
      success: true,
      orderId: payment.order_id,
      rentalId: payment.rental_id,
      alreadyVerified: true,
    });
  }

  // ---- Is this actually paid? ---------------------------------------------
  //
  // The two gateways answer this question in opposite directions and it is
  // the only real difference between them here.
  //
  // Razorpay signs order|payment with the key secret, so a correct HMAC could
  // only have come from somebody holding it.
  //
  // Cashfree signs nothing the browser carries, so nothing the browser says
  // is evidence. The answer is fetched from Cashfree instead — which is the
  // stronger of the two, because a forged callback cannot survive a
  // server-to-server read. The amount is checked as well as the status: a
  // paid order for ₹1 is still a paid order.
  let confirmed = false;
  let paymentRef = razorpay_payment_id ?? '';

  if (provider === 'cashfree') {
    try {
      const status = await getCashfreeOrder(cashfree_order_id!);
      // payments.amount is paise for both gateways; Cashfree speaks rupees.
      confirmed = isPaidFor(status, Number(payment.amount) / 100);
      paymentRef = cashfree_order_id!;
    } catch (error) {
      console.error('[verify] could not read the Cashfree order', error);
      // Unreachable is not unpaid. Leaving the row alone lets the webhook or
      // a retry settle it, where marking it failed would strand real money.
      return NextResponse.json(
        { error: 'We could not confirm this payment just now. It will be updated shortly — please do not pay again.' },
        { status: 503 }
      );
    }
  } else {
    confirmed = verifyPaymentSignature({
      razorpayOrderId: razorpay_order_id!,
      razorpayPaymentId: razorpay_payment_id!,
      signature: razorpay_signature!,
    });
  }

  if (!confirmed) {
    await admin.from('payments').update({ status: 'failed' }).eq('id', payment.id);
    if (payment.order_id) {
      await admin.from('orders').update({ payment_status: 'failed' }).eq('id', payment.order_id);
    }
    if (payment.rental_id) {
      await admin
        .from('rental_bookings')
        .update({ payment_status: 'failed' })
        .eq('id', payment.rental_id);
    }
    return NextResponse.json(
      {
        error:
          provider === 'cashfree'
            ? 'This payment has not gone through. Nothing has been charged.'
            : 'Payment signature verification failed.',
      },
      { status: 400 }
    );
  }

  await admin
    .from('payments')
    .update({
      // Only the gateway that took the money writes its own columns.
      ...(provider === 'razorpay' ? { razorpay_payment_id, razorpay_signature } : {}),
      provider_payment_id: paymentRef,
      status: 'paid',
      verified_at: new Date().toISOString(),
    })
    .eq('id', payment.id);

  // ---- Rental: no stock decrement. A rental returns, so the safas stay in
  // stock and availability is derived from the booking's date range instead.
  if (payment.rental_id) {
    await admin
      .from('rental_bookings')
      .update({
        payment_status: 'advance_paid',
        provider_payment_id: paymentRef,
        ...(provider === 'razorpay' ? { razorpay_payment_id } : {}),
      })
      .eq('id', payment.rental_id);

    return NextResponse.json({ success: true, rentalId: payment.rental_id, orderId: null });
  }

  if (!payment.order_id) {
    return NextResponse.json({ success: true, orderId: null });
  }

  // ---- The rest of an order, paid from My Bookings. Stock was taken with the
  // advance; this only marks the order paid in full, which is what lets a
  // supplier send it.
  if (payment.purpose === 'balance') {
    const { data: settled } = await admin
      .from('orders')
      .update({
        payment_status: 'fully_paid',
        provider_payment_id: paymentRef,
        ...(provider === 'razorpay' ? { razorpay_payment_id } : {}),
      })
      .eq('id', payment.order_id)
      .eq('payment_status', 'advance_paid')
      .select('id');

    if (!settled || settled.length === 0) {
      // Already paid in full another way (e.g. cash recorded by the office).
      // The money is real, so keep the payment and tell the office to refund.
      const { data: current } = await admin.from('orders').select('notes').eq('id', payment.order_id).maybeSingle();
      await admin
        .from('orders')
        .update({
          notes: [current?.notes, `BALANCE PAID TWICE: online payment ${paymentRef} came after the order was already paid in full. Refund it.`]
            .filter(Boolean)
            .join('\n'),
        })
        .eq('id', payment.order_id);
      return NextResponse.json({
        success: true,
        orderId: payment.order_id,
        warning: 'Payment received. This order was already paid in full, so our team will refund this payment.',
      });
    }

    return NextResponse.json({ success: true, orderId: payment.order_id, balancePaid: true });
  }

  await admin
    .from('orders')
    .update({
      payment_status: 'advance_paid',
      provider_payment_id: paymentRef,
      ...(provider === 'razorpay' ? { razorpay_payment_id } : {}),
    })
    .eq('id', payment.order_id);

  // Somebody who was referred has now actually paid for something, which is
  // when the person who referred them earns their credit — not at signup,
  // because paying on signup is paying for invented accounts (supabase/045).
  // A failure here must never fail a paid order; it is logged and left.
  const { error: referralErr } = await admin.rpc('settle_referral_for_order', {
    p_order_id: payment.order_id,
  });
  if (referralErr) console.error('Referral could not be settled:', referralErr.message);

  // Reserve the physical stock now that money has actually arrived.
  // Returns any line we could not satisfy; the payment still stands, so the
  // order is flagged for the admin rather than silently overselling.
  const { data: shortfalls, error: stockErr } = await admin.rpc('apply_order_stock', {
    p_order_id: payment.order_id,
  });

  if (stockErr) {
    return NextResponse.json({
      success: true,
      orderId: payment.order_id,
      warning: `Payment recorded, but stock could not be updated: ${stockErr.message}`,
    });
  }

  if (Array.isArray(shortfalls) && shortfalls.length > 0) {
    const detail = shortfalls
      .map((s: { product_name: string; shortfall: number }) => `${s.product_name} (short ${s.shortfall})`)
      .join(', ');

    await admin
      .from('orders')
      .update({ status: 'pending', notes: `STOCK SHORTFALL: ${detail}` })
      .eq('id', payment.order_id);

    return NextResponse.json({
      success: true,
      orderId: payment.order_id,
      warning: 'Payment received. Some items are short in stock; our team will contact you.',
    });
  }

  return NextResponse.json({ success: true, orderId: payment.order_id });
}
