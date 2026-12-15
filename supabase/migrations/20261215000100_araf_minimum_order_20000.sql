-- Lower the Pay with ARAF minimum order to NGN 20,000 (2,000,000 kobo).
-- Keep the two application-level checks in sync: store eligibility settings
-- and the payment provider's generic minimum-order validation.
-- This migration is safe to re-run and preserves all other ARAF settings.

update public.site_settings
   set value = jsonb_set(
         coalesce(value, '{}'::jsonb),
         '{min_order_minor}',
         to_jsonb(2000000::bigint),
         true
       )
 where key = 'araf';

update public.payment_providers
   set min_order_minor = 2000000
 where id = 'araf';
