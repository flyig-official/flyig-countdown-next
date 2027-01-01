# Flyig Python + Redis + Gmail SMTP Verification Service

Clean, lightweight FastAPI service handling Flyig Founding Access email OTP verification and member persistence in Redis while Cloudflare serves the public Next.js frontend.

## Redis Data Flow

- `flyig:otp:{email}` (TTL `600s`) — HMAC-SHA256 OTP hash, full name, and attempt count. Deleted on verification, SMTP failure, or 5 wrong guesses.
- `flyig:cooldown:{email}` (TTL `60s`) — Resend cooldown guard.
- `flyig:rl:{scope}:{id}` (TTL `900s`) — Per-IP and per-email rate-limit counters.
- `flyig:member:{email}` — Verified Founding Member record + `FLYIG-XXXX-XXXX-XXXX` code (written atomically with `SET ... NX`).
- `flyig:code:{code}` — Reverse lookup linking each access code to its verified email.

## Local Setup (Windows PowerShell)

```powershell
cd backend
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
# Fill in GMAIL_USER, GMAIL_APP_PASSWORD, REDIS_URL, OTP_SECRET, PYTHON_API_KEY inside .env
uvicorn app:app --reload --port 8000
```

## Connecting Cloudflare Web Frontend

Set these environment variables on your Cloudflare Worker (`flyig`):

- `PYTHON_BACKEND_URL` — Public HTTPS URL of this Python service
- `PYTHON_API_KEY` — Same shared secret configured in Python `PYTHON_API_KEY`
- `RESERVATION_COOKIE_SECRET` — Optional 32+ byte random hex string for signed reservation cookies
