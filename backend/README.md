# Flyig Python Backend (Upstash Redis + Supabase + Direct Gmail SMTP)

Hybrid architecture keeping Cloudflare as the public Next.js frontend + proxy:

- **Redis (`REDIS_URL`):** Ephemeral storage ONLY (`flyig:otp:{email}` 10m TTL, `flyig:cooldown:{email}` 60s TTL, `flyig:verify_lock:{email}` 15s lock, `flyig:rl:*` rate limits). Zero permanent member or access-code keys are stored in Redis.
- **Supabase PostgreSQL (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`):** Permanent source of truth in `public.founding_registrations` (`status`, `deadline_eligible`, `access_code_hash`, `access_code_last4`), finalized atomically via `finalize_founding_verification` RPC after email OTP verification.
- **Gmail SMTP (`smtp.gmail.com:465` SSL):** Direct OTP and personalized confirmation emails with sender name `Flyig`.

## Required Supabase SQL Migration (Review Before Applying)

Apply [`supabase/migrations/0002_finalize_founding_verification.sql`](../supabase/migrations/0002_finalize_founding_verification.sql) manually in the Supabase SQL Editor. It is additive and non-destructive: existing rows (including pending registrations) are preserved and existing `redeem_founding_code` compatibility is maintained.

## Local Setup (Windows PowerShell)

```powershell
Set-Location backend
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
# Fill in backend/.env (use strong 32+ char OTP_SECRET, ACCESS_CODE_HASH_SECRET, PYTHON_API_KEY)
uvicorn app:app --host 0.0.0.0 --port 8000
```

Generate 32-byte secrets in PowerShell:

```powershell
.\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_hex(32))"
```
