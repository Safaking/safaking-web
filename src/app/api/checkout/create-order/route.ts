import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { createAdminClient } from '@/lib/supabase-admin';
import { createRazorpayOrder, publicKeyId, toPaise } from '@/lib/razorpay';
import { createCashfreeOrder } from '@/lib/cashfree';
import { activeGateway } from '@/lib/gateway';
import { SITE } from '@/lib/seo';
import { pushWebCommittedForSkus } from '@/lib/desktop-sync';

export const runtime = 'nodejs';

/** Fallback only — the real rate lives in app_settings.advance_rate. */
const DEFAULT_ADVANCE_RATE = 0.2;

interface CartLine {
  productId: string;
  quantity: number;
}

interface CreateOrderBody {
  items: CartLine[];
  customerName: string;
  customerPhone: string;
  shippingAddress: string;
  pincode: string;
}

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Creates a Razorpay order and the matching pending SafaKing order.
 *
 * The request body carries only product ids and quantities. Every price, the
 * delivery charge, the order total and the advance are recomputed here from
 * the database — the client cannot influence what is charged.
 */
/** PostgREST's code for a column that is not there. */
function isMissingColumn(error: { code?: string } | null): boolean {
  return error?.code === '42703';
}

let warnedMigration = false;
function warnMigrationMissing(where: string): void {
  if (warnedMigration) return;
  warnedMigration = true;
  console.error(
    `[checkout] ${where}: the provider columns are missing — supabase/054_payment_provider.sql has not been run on this database. Falling back where possible.`
  );
}

export async function POST(request: Request) {
  let body: CreateOrderBody;
  try {
    body = await request.json();
  } catch {
    return bad('Malformed request body.');
  }

  const { items, customerName, customerPhone, shippingAddress, pincode } = body;

  if (!Array.isArray(items) || items.length === 0) return bad('Your bag is empty.');
  if (items.length > 50) return bad('Too many items in one order.');
  if (!customerName?.trim()) return bad('Full name is required.');
  if (!customerPhone?.trim()) return bad('Phone number is required.');
  if (!shippingAddress?.trim()) return bad('Shipping address is required.');

  // Normalise and reject anything malformed before touching the network.
  const lines: CartLine[] = [];
  for (const item of items) {
    const quantity = Number(item?.quantity);
    if (!item?.productId || typeof item.productId !== 'string') {
      return bad('This bag contains an item that is no longer in the catalogue. Please clear it and add the item again.');
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return bad('Item quantity must be a whole number between 1 and 99.');
    }
    lines.push({ productId: item.productId, quantity });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch (error) {
    // Misconfiguration, not a customer mistake — say so without leaking keys.
    console.error('[checkout]', error);
    return bad('Payments are not configured yet. Please contact us to place this order.', 503);
  }

  // ---- Who is ordering (optional for the shop's own stock) ----------------
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: () => {
          /* read-only in a route handler */
        },
      },
    }
  );
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // ---- Deliverability -----------------------------------------------------
  const cleanPincode = String(pincode ?? '').trim();
  if (!cleanPincode) return bad('Enter a valid pincode / postal code.');
  // Express delivery is enabled across all India & International pincodes

  // ---- Authoritative pricing ---------------------------------------------
  // `available_quantity` already accounts for what JoshiSafaHouse's desktop
  // POS has sold/rented against this SKU — see
  // supabase/017_desktop_inventory_sync.sql — not just this project's own
  // `stock` column, so a safa sold in the shop can't be oversold here.
  // This client ignores row rules, so what customers may buy is checked here:
  // an approved listing, from a supplier who is active and verified.
  const { data: products, error: productErr } = await admin
    .from('products_with_availability')
    .select('id, name, code, price, available_quantity, active, listing_status, supplier_id')
    .in('id', lines.map((l) => l.productId));

  if (productErr) return bad(`Could not price this order: ${productErr.message}`, 500);

  const supplierIds = [...new Set((products ?? []).map((p) => p.supplier_id).filter((id): id is string => !!id))];
  const liveSuppliers = new Set<string>();
  if (supplierIds.length > 0) {
    const { data: suppliers } = await admin
      .from('supplier_profiles')
      .select('id')
      .in('id', supplierIds)
      .eq('active', true)
      .eq('verification_status', 'verified');
    (suppliers ?? []).forEach((s) => liveSuppliers.add(s.id));
  }

  const byId = new Map((products ?? []).map((p) => [p.id, p]));
  const priced: {
    productId: string;
    code: string | null;
    name: string;
    price: number;
    quantity: number;
    supplierId: string | null;
  }[] = [];

  for (const line of lines) {
    const product = byId.get(line.productId);
    if (
      !product ||
      !product.active ||
      product.listing_status !== 'approved' ||
      (product.supplier_id && !liveSuppliers.has(product.supplier_id))
    ) {
      return bad('One of the safas in your bag is no longer available. Please review your bag.');
    }
    if (product.available_quantity < line.quantity) {
      return bad(
        `Only ${product.available_quantity} left of "${product.name}". Please reduce the quantity.`
      );
    }
    priced.push({
      productId: product.id,
      code: product.code,
      name: product.name,
      price: product.price, // <- from the database, never from the request
      quantity: line.quantity,
      supplierId: product.supplier_id,
    });
  }

  // A supplier sends the parcel only once the balance is paid, and the
  // customer pays it from My Bookings — so those orders need an account.
  const hasSupplierItems = priced.some((l) => l.supplierId);
  if (hasSupplierItems && !user) {
    return bad('Please sign in to place this order. You will pay the balance and follow the delivery from My Bookings.', 401);
  }

  // ---- Delivery charges, per supplier, from the database ------------------
  let shippingAmount = 0;
  if (hasSupplierItems) {
    const { data: quote, error: quoteErr } = await admin.rpc('quote_supplier_shipping', {
      p_product_ids: priced.filter((l) => l.supplierId).map((l) => l.productId),
      p_pincode: cleanPincode,
    });
    if (quoteErr) return bad(`Could not work out the delivery charge: ${quoteErr.message}`, 500);
    const charges = (quote ?? []) as { amount: number | null }[];
    if (charges.some((c) => c.amount == null)) {
      return bad('One of the items cannot be delivered to this pincode right now.');
    }
    shippingAmount = charges.reduce((sum, c) => sum + Number(c.amount), 0);
  }

  // Advance percentage is admin-controlled (10-30% per the business rules), so
  // it is read from the database rather than hardcoded.
  const { data: rateRow } = await admin
    .from('app_settings')
    .select('value')
    .eq('key', 'advance_rate')
    .maybeSingle();

  const advanceRate = Number(rateRow?.value ?? DEFAULT_ADVANCE_RATE);

  const itemsAmount = priced.reduce((sum, l) => sum + l.price * l.quantity, 0);
  const totalAmount = itemsAmount + shippingAmount;

  if (itemsAmount <= 0) return bad('Order total must be greater than zero.');

  // ---- Store credit, read here and nowhere else ---------------------------
  // The browser never says how much credit to use: it is read from the ledger
  // under the server's own key, capped at the share of an order the shop
  // allows, and spent in a ledger row tied to this order. The database refuses
  // a second spend row for the same order, so a retried checkout cannot spend
  // the same rupees twice (supabase/045).
  let creditApplied = 0;
  if (user) {
    const [{ data: balanceRow }, { data: shareRow }] = await Promise.all([
      admin.rpc('credit_balance', { p_user: user.id }),
      admin.from('app_settings').select('value').eq('key', 'credit_max_share').maybeSingle(),
    ]);
    const available = Math.max(0, Math.floor(Number(balanceRow ?? 0)));
    const maxShare = Math.min(100, Math.max(0, Number(shareRow?.value ?? 50)));
    creditApplied = Math.min(available, Math.floor((totalAmount * maxShare) / 100));
  }

  const payableAmount = totalAmount - creditApplied;
  const advanceAmount = Math.round(payableAmount * advanceRate);
  const balanceAmount = payableAmount - advanceAmount;

  // ---- Create the SafaKing order first, so a payment always has a home ----
  const { data: order, error: orderErr } = await admin
    .from('orders')
    .insert({
      customer_id: user?.id ?? null,
      customer_name: customerName.trim(),
      customer_phone: customerPhone.trim(),
      customer_email: user?.email ?? null,
      shipping_address: `${shippingAddress.trim()} (Pincode: ${cleanPincode})`,
      pincode: cleanPincode,
      shipping_amount: shippingAmount,
      total_amount: totalAmount,
      credit_applied: creditApplied,
      advance_amount: advanceAmount,
      balance_amount: balanceAmount,
      payment_status: 'advance_pending',
      status: 'pending',
    })
    .select('id')
    .single();

  if (orderErr || !order) {
    return bad(`Could not create the order: ${orderErr?.message ?? 'unknown error'}`, 500);
  }

  // The discount above is only honest if the credit is actually taken off the
  // ledger. If that fails the order must not stand, or the shop has given
  // money away without recording it.
  if (creditApplied > 0 && user) {
    const { error: spendErr } = await admin.from('credit_ledger').insert({
      user_id: user.id,
      amount: -creditApplied,
      reason: 'Used on an order',
      order_id: order.id,
    });
    if (spendErr) {
      await admin.from('orders').delete().eq('id', order.id);
      return bad('Your credit could not be applied just now. Please try again.', 500);
    }
  }

  const { error: itemsErr } = await admin.from('order_items').insert(
    priced.map((l) => ({
      order_id: order.id,
      product_id: l.productId,
      product_name: l.name,
      price: l.price,
      quantity: l.quantity,
    }))
  );

  if (itemsErr) {
    await admin.from('orders').delete().eq('id', order.id); // don't leave a half order
    return bad(`Could not save the order items: ${itemsErr.message}`, 500);
  }

  // One parcel per supplier, with the fee split fixed now. The database
  // re-works the delivery charges and refuses the order if they moved.
  if (hasSupplierItems) {
    const { error: shipmentErr } = await admin.rpc('record_order_shipments', { p_order_id: order.id });
    if (shipmentErr) {
      await admin.from('orders').delete().eq('id', order.id);
      return bad(
        shipmentErr.code === 'P0001' ? shipmentErr.message : `Could not prepare the delivery: ${shipmentErr.message}`,
        409
      );
    }
  }

  // Tell the desktop POS these safas are now committed on the web, so its
  // own availability figure reflects it. Best-effort (never throws) — but
  // awaited, since a serverless function can be frozen the instant it
  // returns a response, before a genuinely fire-and-forget call completes.
  // Suppliers' products are not the shop's stock, so they are not sent.
  await pushWebCommittedForSkus(
    admin,
    priced.filter((l) => !l.supplierId).map((l) => l.code).filter((c): c is string => !!c)
  );

  // ---- The gateway --------------------------------------------------------
  // Everything above this line is the same whoever takes the money: the
  // prices, the stock, the credit and the shipments are all settled already.
  // Only the last step differs, which is why the switch lives here and not
  // in four places.
  const gateway = activeGateway();
  const notes = {
    total_amount: totalAmount,
    credit_applied: creditApplied,
    advance_amount: advanceAmount,
    shipping_amount: shippingAmount,
  };

  try {
    if (gateway === 'cashfree') {
      // Cashfree takes OUR order id, so the SafaKing order id is the handle
      // on both sides and there is no second identifier to reconcile.
      // The magnitude check in toRupees only catches a paise figure big
      // enough to look absurd; 35282 paise is also a believable 35,282
      // rupees, and would be charged as one. This is the check that
      // actually holds: the rupee figure sent to Cashfree and the paise
      // figure stored on the payment row must be the same money.
      if (Math.round(advanceAmount * 100) !== toPaise(advanceAmount)) {
        console.error('[checkout] advance amount is not in rupees', { advanceAmount });
        return NextResponse.json(
          { error: 'Could not start the payment. Nothing has been charged.' },
          { status: 500 }
        );
      }

      const cfOrder = await createCashfreeOrder({
        orderId: order.id,
        // Rupees, not paise. toPaise is deliberately absent here.
        amountRupees: advanceAmount,
        customer: {
          id: user?.id ?? `guest_${order.id.slice(0, 8)}`,
          phone: customerPhone.trim(),
          name: customerName.trim(),
          ...(user?.email ? { email: user.email } : {}),
        },
        // Where Cashfree sends the customer afterwards. Set at order
        // creation, not at checkout — and it is what makes one code path
        // work for the website and the Android app alike, because a
        // redirect needs no native plugin.
        returnUrl: `${SITE}/checkout/return?order_id={order_id}`,
        note: `SafaKing advance for order ${order.id.slice(0, 8)}`,
      });

      const cfOrdErr = (
        await admin
          .from('orders')
          .update({ payment_provider: 'cashfree', provider_order_id: order.id })
          .eq('id', order.id)
      ).error;

      const cfPayErr = (
        await admin.from('payments').insert({
          order_id: order.id,
          provider: 'cashfree',
          provider_order_id: order.id,
          // Stored in paise like every other row, so reporting that predates
          // Cashfree keeps adding up.
          amount: toPaise(advanceAmount),
          currency: 'INR',
          status: 'created',
          notes,
        })
      ).error;

      // Cashfree has nowhere else to put its order id: there is no legacy
      // column for it. Taking the money anyway would mean a payment nothing
      // can ever match back to an order, so refuse instead — and say plainly
      // in the log that the migration is what is missing.
      if (cfOrdErr || cfPayErr) {
        if (isMissingColumn(cfOrdErr) || isMissingColumn(cfPayErr)) {
          warnMigrationMissing('cashfree checkout');
        }
        console.error('[checkout] could not record the Cashfree order', cfOrdErr ?? cfPayErr);
        await admin
          .from('orders')
          .update({ status: 'cancelled', payment_status: 'failed' })
          .eq('id', order.id);
        return NextResponse.json(
          { error: 'Payments are briefly unavailable. Nothing has been charged — please try again shortly.' },
          { status: 503 }
        );
      }

      return NextResponse.json({
        orderId: order.id,
        gateway: 'cashfree',
        // What the Cashfree checkout needs. Short-lived — never stored.
        paymentSessionId: cfOrder.payment_session_id,
        cashfreeOrderId: order.id,
        amount: toPaise(advanceAmount),
        currency: 'INR',
        itemsAmount,
        shippingAmount,
        totalAmount,
        creditApplied,
        payableAmount,
        advanceAmount,
        balanceAmount,
        advanceRate,
        balanceBeforeDispatch: hasSupplierItems,
      });
    }

    const rzpOrder = await createRazorpayOrder(
      toPaise(advanceAmount),
      `safaking_${order.id.slice(0, 8)}`,
      { safaking_order_id: order.id, customer_phone: customerPhone.trim() }
    );

    // Written with the provider columns where they exist, without them where
    // they do not. 054 may not have run yet, and Razorpay predates it: losing
    // razorpay_order_id because a NEW column is missing would mean the
    // customer pays and verify can never find the order again.
    let ordErr = (
      await admin
        .from('orders')
        .update({
          razorpay_order_id: rzpOrder.id,
          payment_provider: 'razorpay',
          provider_order_id: rzpOrder.id,
        })
        .eq('id', order.id)
    ).error;

    if (isMissingColumn(ordErr)) {
      warnMigrationMissing('orders');
      ordErr = (
        await admin
          .from('orders')
          .update({ razorpay_order_id: rzpOrder.id })
          .eq('id', order.id)
      ).error;
    }

    let payErr = (
      await admin.from('payments').insert({
        order_id: order.id,
        razorpay_order_id: rzpOrder.id,
        provider: 'razorpay',
        provider_order_id: rzpOrder.id,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency,
        status: 'created',
        notes,
      })
    ).error;

    if (isMissingColumn(payErr)) {
      warnMigrationMissing('payments');
      payErr = (
        await admin.from('payments').insert({
          order_id: order.id,
          razorpay_order_id: rzpOrder.id,
          amount: rzpOrder.amount,
          currency: rzpOrder.currency,
          status: 'created',
          notes,
        })
      ).error;
    }

    // Checked, not shrugged at. Without razorpay_order_id on the order there
    // is nothing for verify to match a payment against later.
    if (ordErr || payErr) {
      console.error('[checkout] could not record the Razorpay order', ordErr ?? payErr);
      await admin
        .from('orders')
        .update({ status: 'cancelled', payment_status: 'failed' })
        .eq('id', order.id);
      return NextResponse.json(
        { error: 'Could not start the payment. Nothing has been charged — please try again.' },
        { status: 503 }
      );
    }

    return NextResponse.json({
      orderId: order.id,
      gateway: 'razorpay',
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: publicKeyId(),
      // Echoed back so the UI shows the server's figures, not its own guess.
      itemsAmount,
      shippingAmount,
      totalAmount,
      creditApplied,
      payableAmount,
      advanceAmount,
      balanceAmount,
      advanceRate,
      balanceBeforeDispatch: hasSupplierItems,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payment setup failed.';
    await admin
      .from('orders')
      .update({ status: 'cancelled', payment_status: 'failed' })
      .eq('id', order.id);
    return bad(message, 502);
  }
}
