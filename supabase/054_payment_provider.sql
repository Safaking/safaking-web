-- Migration 054: make the payment tables gateway-neutral.
--
-- The shop is moving from Razorpay to Cashfree. Both tables name Razorpay in
-- their columns, which was right when there was one gateway and is wrong the
-- moment there are two.
--
-- NOTHING IS RENAMED OR DROPPED.
--
-- Every razorpay_* column stays exactly where it is, with its data. There are
-- live orders whose refunds still have to go back through Razorpay — a
-- booking paid for last month cannot be refunded by a gateway that never took
-- the money — so that path has to keep working for months yet. A rename here
-- would break it on the day it deployed, and for a gain that is only tidiness.
--
-- What is added is a provider-neutral set beside them. New payments write
-- both; old rows are backfilled so a single query answers for either gateway.
--
-- Safe to run twice. Safe to run BEFORE the code that uses it, which is the
-- order that avoids a deploy landing on columns that do not exist yet.

-- ---------------------------------------------------------------------------
-- payments
-- ---------------------------------------------------------------------------
alter table public.payments
  add column if not exists provider text not null default 'razorpay'
    check (provider in ('razorpay', 'cashfree')),
  -- The gateway's handle for the order. For Razorpay this is theirs; for
  -- Cashfree it is OURS, because Cashfree takes the order id we give it.
  add column if not exists provider_order_id text,
  add column if not exists provider_payment_id text;

-- Old rows are all Razorpay, and the default above already says so.
update public.payments
   set provider_order_id   = coalesce(provider_order_id, razorpay_order_id),
       provider_payment_id = coalesce(provider_payment_id, razorpay_payment_id)
 where provider_order_id is null
    or (provider_payment_id is null and razorpay_payment_id is not null);

create index if not exists payments_provider_order_idx
  on public.payments (provider, provider_order_id);

-- The old unique index is on razorpay_order_id, which Cashfree rows leave
-- null — and several nulls do not collide, so it stops protecting anything
-- once both gateways are live. This one covers whichever gateway wrote the
-- row, and is what actually stops a replayed webhook creating a second
-- payment for one order.
create unique index if not exists payments_provider_order_key
  on public.payments (provider, provider_order_id)
  where provider_order_id is not null;

-- ---------------------------------------------------------------------------
-- orders
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists payment_provider text
    check (payment_provider in ('razorpay', 'cashfree')),
  add column if not exists provider_order_id text;

update public.orders
   set payment_provider  = coalesce(payment_provider, 'razorpay'),
       provider_order_id = coalesce(provider_order_id, razorpay_order_id)
 where razorpay_order_id is not null
   and (payment_provider is null or provider_order_id is null);

create index if not exists orders_provider_order_idx
  on public.orders (payment_provider, provider_order_id);

-- The gateway's payment reference, written for both gateways. orders and
-- rental_bookings each carry a razorpay_payment_id today; putting a Cashfree
-- reference in a column with Razorpay in its name is the kind of small lie
-- that costs an afternoon a year from now, when somebody greps for it.
alter table public.orders
  add column if not exists provider_payment_id text;

alter table public.rental_bookings
  add column if not exists provider_payment_id text;

update public.orders
   set provider_payment_id = razorpay_payment_id
 where provider_payment_id is null and razorpay_payment_id is not null;

update public.rental_bookings
   set provider_payment_id = razorpay_payment_id
 where provider_payment_id is null and razorpay_payment_id is not null;

comment on column public.payments.provider is
  'Which gateway took this money. Decides which API can refund it.';
comment on column public.payments.amount is
  'PAISE, for both gateways. Cashfree is called in rupees and converted on the '
  'way in, so every row in this column stays comparable with every other.';

select 'payment provider columns ready' as status;
