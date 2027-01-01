# Cloudflare D1 & Gmail SMTP (`worker-mailer`) Migration Runbook

This document covers deploying, migrating existing verified Supabase registrations, verifying Gmail SMTP, and rolling back safely without losing data.

## 1. Prerequisites & Secrets

Required Cloudflare Worker secrets (set via `wrangler secret put <NAME>`):

- `OTP_HASH_SECRET` — 32+ byte random hex string
- `ACCESS_CODE_HASH_SECRET` — 32+ byte random hex string
- `RESERVATION_COOKIE_SECRET` — 32+ byte random hex string
- `RATE_LIMIT_HASH_SECRET` — 32+ byte random hex string
- `EMAIL_PROVIDER` — `"gmail"` (primary) or `"appsscript"` / `"resend"` (rollback)
- `GMAIL_USER` — Gmail address authenticating to `smtp.gmail.com:465`
- `GMAIL_APP_PASSWORD` — 16-character Google App Password (never stored in repo)
- `EMAIL_FROM` — e.g. `"Flyig <your-address@gmail.com>"` (optional; defaults to `Flyig <$GMAIL_USER>`)
- `EMAIL_REPLY_TO` — optional Reply-To address
- `STORAGE_BACKEND` — `"d1"` (default) or `"supabase"` (rollback)
- `SUPABASE_URL` & `SUPABASE_SERVICE_ROLE_KEY` — preserved for `/api/founding/redeem` verified account identity checks and optional `STORAGE_BACKEND=supabase` rollback
- `TURNSTILE_SECRET_KEY` & `TURNSTILE_ENABLED` — optional Cloudflare Turnstile enforcement

## 2. Bind Existing D1 Database (`flyig-db`) & Existing Worker (`flyig`)

> Do **not** run `wrangler d1 create` — `flyig` and `flyig-db` already exist in Cloudflare.

```powershell
# 1. Verify active Cloudflare account, existing Worker, and existing D1 database ID
pnpm exec wrangler whoami
pnpm exec wrangler deployments list --name flyig
pnpm exec wrangler d1 list

# 2. Copy the existing database_id for "flyig-db" into wrangler.jsonc under d1_databases[0].database_id

# 3. Apply D1 migrations locally and remotely
pnpm exec wrangler d1 migrations apply DB --local
pnpm exec wrangler d1 migrations apply DB --remote
```

## 3. Migrate Existing Verified Registrations (Zero Supabase Deletion)

Supabase tables remain completely untouched. Export existing registrations and redemptions read-only into an idempotent SQL seed file and apply it to D1:

```powershell
$env:SUPABASE_URL="https://your-project.supabase.co"
$env:SUPABASE_SERVICE_ROLE_KEY="your-service-role-key"
node scripts/export-supabase-to-d1.mjs > d1-seed-from-supabase.sql

# Inspect row counts before applying
pnpm exec wrangler d1 execute DB --remote --file=d1-seed-from-supabase.sql
pnpm exec wrangler d1 execute DB --remote --command="SELECT status, COUNT(*) AS total FROM founding_registrations GROUP BY status;"
Remove-Item d1-seed-from-supabase.sql
```

> **Important:** Keep the exact same `ACCESS_CODE_HASH_SECRET` value when migrating from Supabase so previously issued `FLYIG-XXXX-XXXX-XXXX` codes remain verifiable against their stored `access_code_hash`.

## 4. Instant Rollback Procedure

No Supabase rows or RPCs are removed during this migration. To roll back immediately without redeploying:

1. **Email-only rollback:**
   ```powershell
   "appsscript" | pnpm exec wrangler secret put EMAIL_PROVIDER
   ```
   (Ensure `APPS_SCRIPT_URL` and `APPS_SCRIPT_SECRET` remain set, or use `"resend"` + `RESEND_API_KEY`.)
2. **Storage rollback to Supabase:**
   ```powershell
   "supabase" | pnpm exec wrangler secret put STORAGE_BACKEND
   ```
3. **Full code rollback:** Redeploy `main` or revert the migration commit.
