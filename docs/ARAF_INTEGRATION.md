# Pay with ARAF

Dear and Daily connects to the **Pay with ARAF partner API** (not the separate internal ARAF staff portal) and redirects the shopper to Pay with ARAF's hosted customer checkout. Dear and Daily does not collect BVN, identity documents, credit information or customer OTPs.

## Configuration

Required server-side Vercel variables:

- `ARAF_SECRET_KEY`: `sk_test_…` for sandbox or `sk_live_…` for production.
- `ARAF_VENDOR_REFERENCE`: the approved vendor reference issued in Pay with ARAF (currently configured as `self`).
- `ARAF_WEBHOOK_SECRET`: webhook signing secret from Pay with ARAF (`whsec_…`).
- `PAYMENT_ENVIRONMENT`: `test` with `sk_test_`, or `live` with `sk_live_`.
- `NEXT_PUBLIC_SITE_URL`: Dear and Daily's public URL, registered as an approved return/cancel origin in Pay with ARAF.

`ARAF_MODE` may be omitted; the server selects live mode when `ARAF_SECRET_KEY` is configured. Set it to `disabled` to turn the integration off. The local simulator remains available only when explicitly set to `simulator` in development/demo; it is disabled in production.

The API host is derived from the key prefix:

| Key | API host |
| --- | --- |
| `sk_test_…` | `https://api.sandbox.araf.ng/api/v1` |
| `sk_live_…` | `https://api.araf.ng/api/v1` |

`ARAF_BASE_URL` is an optional override, not required for standard deployments. The hosted checkout URL is taken from the API response; Dear and Daily does not guess or hardcode the checkout domain.

## Deployment environment guard

Use Vercel **Preview** for sandbox testing: set `APP_ENV=demo`, `PAYMENT_ENVIRONMENT=test`, and add the matching sandbox `ARAF_SECRET_KEY`, `ARAF_VENDOR_REFERENCE`, and `ARAF_WEBHOOK_SECRET` to Preview. The demo environment forces test payment mode.

Keep Vercel **Production** at `APP_ENV=production`. Production refuses to enable Pay with ARAF when the configured key is `sk_test_…` or the payment environment is `test`; ARAF stays unavailable until a Bank-approved `sk_live_…` key and live webhook secret are configured with `PAYMENT_ENVIRONMENT=live`. Do not use the sandbox key on the production storefront.

## Customer checkout

1. Dear and Daily creates its order and payment record server-side.
2. The server verifies every ordered product is marked ARAF-eligible and its category is active.
3. It creates a checkout session using `POST /api/v1/checkout/sessions`, Bearer secret-key authentication and an `Idempotency-Key` tied to the payment reference.
4. The shopper is redirected to the `checkout_url` returned by Pay with ARAF. Pay with ARAF owns the customer identity/OTP/financing journey.
5. Return redirects are not treated as proof of payment. Signed webhooks update the order lifecycle.

The partner API requires positive item lines whose total equals the checkout amount. Dear and Daily sends the actual item quantities, unit prices and category slugs; each product must be marked ARAF-eligible and its category must be active and permitted for the approved vendor. Confirm that Dear and Daily category slugs match the category list approved for vendor reference `self`.

Until order-level discounts, delivery fees and taxes can be represented under an approved Pay with ARAF line-item policy, Dear and Daily refuses ARAF checkout for orders where those adjustments make the item-line total differ from the payable order total. The customer can select another payment method. It does not falsify item prices or categories to force a match.

**Customer equity is not implemented in this first checkout release.** The session does not send `customer_equity_amount`, and Dear and Daily does not collect or confirm an equity/down-payment contribution. Do not enable an ARAF vendor/product configuration that requires merchant-collected equity for this integration. If the Bank's decision requires equity or the vendor-payment amount is lower than the full order total, the current settlement reconciliation intentionally refuses to mark the order paid; the equity collection and confirmation flow must be added before supporting that case.

**Partial-eligibility cart revision is also not implemented yet.** When the Bank offers financing below the full cart and equity is not enabled, Pay with ARAF expects the merchant to revise the cart and create a replacement session using `revises_session_id`. Dear and Daily does not yet perform that cart-revision flow. A return to the store without a confirmed full settlement must remain unpaid and must not be treated as a completed order.

## Webhooks and financial state

The webhook endpoint is `POST /api/webhooks/araf`. It verifies the exact raw request body using `ARAF-Signature` (`t=…,v1=…`), HMAC-SHA256, a 300-second tolerance, and constant-time comparison. It checks `ARAF-Event-Id` against the signed payload, matches the `livemode` flag to the configured key, de-duplicates by event ID, and ignores stale `resource_version` values.

- Application created/action-required/under-review/eligible/declined events update financing progress only.
- Financing approved/booked events are not payment confirmation.
- Only `vendor.payment_confirmed` with a valid settlement reference and exact amount/currency can confirm payment.
- `goods.release_authorized` is independently verified through `GET /api/v1/releases/{reference}`; the API response must match the order and amount.
- Fulfilment updates for ARAF orders are blocked in the database until a release is verified as `AUTHORIZED`.
- `goods.release_suspended`, revoked or consumed release states do not permit fulfilment.

Duplicate events are acknowledged safely. Invalid state transitions are recorded without changing the order to paid. Transient database/API failures return a retryable 5xx response.

## Sandbox verification checklist

1. Confirm the test key, vendor reference and webhook secret all belong to the same Pay with ARAF sandbox partner.
2. Confirm the Dear and Daily site origin is approved for both return and cancel URLs.
3. Run a sandbox checkout through the hosted customer journey.
4. Verify application approval leaves the order unpaid.
5. Verify vendor payment confirmation with the exact amount changes payment status to paid.
6. Verify a mismatched amount/currency does not confirm payment.
7. Verify release authorization is independently checked and fulfilment is blocked before it.
8. Replay an event and send an older resource version; neither may be applied twice or roll state backward.
9. Verify sandbox events are rejected by a production-key deployment and vice versa.

The live adapter is implemented against the partner API contract in Pay with ARAF's `API_DOCUMENTATION.md`, `INTEGRATION_GUIDE.md` and `documentation/openapi.yaml`. Production activation still requires the Bank's approval, a production key, approved vendor/domain configuration and a complete sandbox-to-production certification run.
