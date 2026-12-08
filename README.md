# Dear and Daily — premium food commerce platform

Dear and Daily is a category-agnostic food commerce platform. It launches with cultured yoghurt in Nigeria. One Next.js app serves four experiences:

| Experience | Path | Who |
|---|---|---|
| Storefront | `/`, `/shop`, `/products/[slug]`, `/cart`, `/checkout`, `/track-order`, CMS pages | Shoppers (guest or signed in) |
| Customer account | `/account/*` | Signed-in customers |
| Business operating system | `/admin/*` | Staff, by role (MFA required) |
| Delivery portal | `/delivery/*` | Couriers (mobile-first) |

**Stack:**
- **App:** Next.js 16 (App Router, Cache Components), TypeScript, Tailwind CSS 4, Radix UI, Motion, Lucide, React Hook Form + Zod, TanStack Query.
- **Supabase:** Postgres, Auth with TOTP MFA, Storage and Row Level Security.
- **Payments:** Paystack, Flutterwave, manual bank transfer, and Pay with ARAF. **ARAF runs as a simulator only.**
- **Messaging:** Resend for email and Termii for SMS, both optional.
- **Hosting and jobs:** Vercel, with Vercel Cron (or any scheduler) for background jobs.

> **Status — read this first.** This is a working application against a local Supabase stack. It has **not** been deployed to the demo or production sites yet; that needs the owner's accounts and credentials. Live payments have not been exercised; gateways were tested with signed fixtures and mocked provider responses. Live ARAF is **not implemented**: no ARAF API documentation was available, so only a clearly labelled simulator exists. It runs on the demo and is refused on the production shop. Product photography is generated placeholder art and is labelled as such in admin.

## Quick start (local)

Requirements: Node 22+, Docker, and the Supabase CLI (`npx supabase`).

```bash
npm ci
npx supabase start                 # local Postgres/Auth/Storage; prints local keys
cp .env.example .env.local         # paste the local URL/anon/service keys from `supabase status`
npx supabase db reset              # applies migrations + dev-only seed (demo catalogue, zones, CMS)
npm run dev                        # http://localhost:3000
```

### Create your first admin

No admin account or password is seeded.

1. Register normally at `/register` and confirm your email. Locally, Supabase's Inbucket shows the mail at http://127.0.0.1:54324.
2. Run:
   ```bash
   npm run admin:grant -- you@example.com super_admin
   ```
3. Sign in at `/login`. You'll be asked to set up two-step verification (TOTP) before `/admin` opens.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `build` / `start` | Next.js |
| `npm run typecheck` | `next typegen && tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm test` | Vitest: unit + database integration (needs the local Supabase stack) |
| `npm run test:unit` | Unit tests only (no database) |
| `npm run test:db` | Integration tests against local Supabase (mutates local data) |
| `npm run test:e2e` | Playwright (desktop + mobile projects, axe accessibility checks) |
| `npm run admin:grant -- <email> <role>` | Grant a staff role to an existing account |

## Documentation

| Doc | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System design, data flow, trust boundaries |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | Phases, what's done, what's next |
| [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) | Tokens, type, components, accessibility rules |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Tables, key functions, RLS model |
| [docs/PAYMENT_INTEGRATIONS.md](docs/PAYMENT_INTEGRATIONS.md) | Paystack, Flutterwave, bank transfer, webhooks, reconciliation |
| [docs/ARAF_INTEGRATION.md](docs/ARAF_INTEGRATION.md) | ARAF adapter, simulator, what's needed to go live |
| [docs/ADMIN_USER_GUIDE.md](docs/ADMIN_USER_GUIDE.md) | How staff run the business day to day |
| [docs/SECURITY.md](docs/SECURITY.md) | Controls, secrets handling, threat notes |
| [docs/TEST_REPORT.md](docs/TEST_REPORT.md) | What was executed and the actual results |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Environments, CI/CD, migrations, backups, rollback |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

Production deployments are triggered from the `main` branch.
