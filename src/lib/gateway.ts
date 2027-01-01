import 'server-only';

/**
 * Which gateway takes the next payment.
 *
 * Chosen by configuration, not by a code change, for one reason: this
 * integration has never taken a real rupee. Writing Cashfree in and deleting
 * Razorpay would mean the first proof it works is a customer's money. With a
 * switch, the code can deploy while the shop keeps taking payments exactly as
 * before, and the changeover is a variable and a redeploy — reversible in the
 * same two minutes if the first sandbox payment misbehaves.
 *
 *   CASHFREE_CLIENT_ID + CASHFREE_CLIENT_SECRET set  ->  Cashfree
 *   neither set                                      ->  Razorpay, as today
 *
 * PAYMENT_GATEWAY=razorpay forces the old one back even with Cashfree keys
 * present, which is the thing to reach for at 9pm when something is wrong and
 * nobody wants to go hunting for which variable to delete.
 *
 * This only decides who takes the NEXT payment. It never decides who refunds
 * an old one: that is read off the payment row, because the gateway that took
 * the money is the only one that can give it back.
 */

export type Gateway = 'razorpay' | 'cashfree';

export function activeGateway(): Gateway {
  const forced = process.env.PAYMENT_GATEWAY?.trim().toLowerCase();
  if (forced === 'razorpay') return 'razorpay';
  if (forced === 'cashfree') return 'cashfree';

  const cashfreeReady = Boolean(
    process.env.CASHFREE_CLIENT_ID && process.env.CASHFREE_CLIENT_SECRET
  );
  return cashfreeReady ? 'cashfree' : 'razorpay';
}

export const usingCashfree = () => activeGateway() === 'cashfree';
