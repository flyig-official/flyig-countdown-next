"""
Flyig Verification API (Python + Upstash Redis + Supabase + Direct Gmail SMTP).

Architecture guarantees:
  - Cloudflare hosts ONLY the public Next.js frontend and thin API proxies.
  - Redis is used EXCLUSIVELY for ephemeral OTP challenges, resend cooldowns,
    short verification locks, and rate limits (never permanent members or codes).
  - Supabase PostgreSQL (`founding_registrations`) is the permanent source of truth,
    finalized atomically via `finalize_founding_verification` RPC after email OTP proof.
  - Direct Gmail SMTP (`smtp.gmail.com:465` SSL) sends OTP and confirmation emails.
"""

from __future__ import annotations

import hmac
import html
import os
import re
import secrets
import smtplib
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr
from hashlib import sha256
from typing import Any, Callable, Protocol

from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import redis

from database import FoundingDatabase, SupabaseFoundingDatabase

load_dotenv()

OTP_LENGTH = 6
OTP_TTL_SECONDS = 600  # 10 minutes
OTP_RESEND_COOLDOWN_SECONDS = 60  # 60 seconds
OTP_MAX_ATTEMPTS = 5
VERIFY_LOCK_TTL_SECONDS = 15
MIN_SECRET_LENGTH = 32
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

TARGET_TIMESTAMP_MS = 1798914600000  # Jan 3, 2027 00:00:00 IST (Jan 2, 2027 18:30:00 UTC)
TARGET_DEADLINE_ISO = "2027-01-02T18:30:00+00:00"

BENEFIT_TERMS_VERSION = "v1-founding-fair-use"
BENEFIT_TERMS_SHORT = (
    "Lifetime core platform access for verified pre-zero members. "
    "AI usage is subject to a defined monthly fair-use allowance—not unlimited AI usage."
)
EMAIL_PATTERN = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


# Atomic Lua scripts executed single-threaded in Redis
RATE_LIMIT_LUA = """
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
"""

ISSUE_OTP_LUA = """
redis.call("HSET", KEYS[1],
  "full_name", ARGV[1],
  "otp_hash", ARGV[2],
  "attempts", "0",
  "max_attempts", ARGV[3],
  "created_at_ms", ARGV[4]
)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[5]))
return 1
"""

RELEASE_ON_SMTP_FAIL_LUA = """
redis.call("DEL", KEYS[1])
if redis.call("GET", KEYS[2]) == ARGV[1] then
  redis.call("DEL", KEYS[2])
end
return 1
"""

VERIFY_CLAIM_LUA = """
if redis.call("EXISTS", KEYS[1]) == 0 then
  return {"OTP_MISSING", 0, "", ""}
end
local ttl = redis.call("TTL", KEYS[1])
if ttl <= 0 then
  redis.call("DEL", KEYS[1])
  return {"OTP_EXPIRED", 0, "", ""}
end
local vals = redis.call("HMGET", KEYS[1], "attempts", "max_attempts", "otp_hash", "full_name")
local attempts = tonumber(vals[1] or "0")
local max_attempts = tonumber(vals[2] or "5")
local stored_hash = vals[3] or ""
local full_name = vals[4] or ""
if attempts >= max_attempts then
  redis.call("DEL", KEYS[1])
  return {"OTP_LOCKED", 0, "", ""}
end
if stored_hash ~= ARGV[1] then
  local next_attempts = redis.call("HINCRBY", KEYS[1], "attempts", 1)
  if next_attempts >= max_attempts then
    redis.call("DEL", KEYS[1])
    return {"OTP_LOCKED", 0, "", ""}
  end
  return {"OTP_INVALID", max_attempts - next_attempts, "", ""}
end
local locked = redis.call("SET", KEYS[2], ARGV[2], "EX", tonumber(ARGV[3]), "NX")
if not locked then
  return {"VERIFY_IN_PROGRESS", 0, "", ""}
end
return {"CLAIMED", 0, full_name, stored_hash}
"""

RELEASE_VERIFY_LOCK_LUA = """
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("DEL", KEYS[1])
end
return 1
"""

CONSUME_CHALLENGE_LUA = """
redis.call("DEL", KEYS[1], KEYS[2])
if redis.call("GET", KEYS[3]) == ARGV[1] then
  redis.call("DEL", KEYS[3])
end
return 1
"""


class ConfigurationError(RuntimeError):
    """Raised when required environment variables or strong secrets are missing."""


class RedisLike(Protocol):
    """Minimal Redis interface required by Flyig's ephemeral OTP store."""

    def ping(self) -> Any: ...
    def set(
        self,
        name: str,
        value: str,
        ex: int | None = None,
        nx: bool = False,
    ) -> Any: ...
    def ttl(self, name: str) -> int: ...
    def eval(self, script: str, numkeys: int, *keys_and_args: Any) -> Any: ...


@dataclass(frozen=True)
class Settings:
    environment: str
    redis_url: str
    supabase_url: str
    supabase_service_role_key: str
    email_app_name: str
    gmail_user: str
    gmail_app_password: str
    otp_secret: str
    access_code_hash_secret: str
    python_api_key: str | None
    allowed_origins: tuple[str, ...]

    @property
    def is_production(self) -> bool:
        return self.environment not in ("development", "test")

    def validate(self) -> None:
        if not self.redis_url:
            raise ConfigurationError("REDIS_URL must be configured.")
        if not self.supabase_url or not self.supabase_service_role_key:
            raise ConfigurationError(
                "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured."
            )
        if not self.gmail_user or not self.gmail_app_password:
            raise ConfigurationError(
                "GMAIL_USER and GMAIL_APP_PASSWORD must be configured."
            )

        if self.is_production:
            if len(self.otp_secret) < MIN_SECRET_LENGTH:
                raise ConfigurationError(
                    "OTP_SECRET must be at least 32 characters in production."
                )
            if len(self.access_code_hash_secret) < MIN_SECRET_LENGTH:
                raise ConfigurationError(
                    "ACCESS_CODE_HASH_SECRET must be at least 32 characters in production."
                )
            if not self.python_api_key or len(self.python_api_key) < MIN_SECRET_LENGTH:
                raise ConfigurationError(
                    "PYTHON_API_KEY must be at least 32 characters in production."
                )
        else:
            if not self.otp_secret or not self.access_code_hash_secret:
                raise ConfigurationError(
                    "OTP_SECRET and ACCESS_CODE_HASH_SECRET must be set."
                )

    @classmethod
    def from_env(cls) -> "Settings":
        environment = (os.getenv("ENVIRONMENT", "production").strip().lower() or "production")
        raw_origins = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000")
        allowed_origins = tuple(
            origin.strip() for origin in raw_origins.split(",") if origin.strip()
        )
        return cls(
            environment=environment,
            redis_url=os.getenv("REDIS_URL", "").strip(),
            supabase_url=os.getenv("SUPABASE_URL", "").strip(),
            supabase_service_role_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip(),
            email_app_name=os.getenv("EMAIL_APP_NAME", "Flyig").strip() or "Flyig",
            gmail_user=os.getenv("GMAIL_USER", "").strip(),
            gmail_app_password=os.getenv("GMAIL_APP_PASSWORD", "").strip(),
            otp_secret=os.getenv("OTP_SECRET", "").strip(),
            access_code_hash_secret=os.getenv("ACCESS_CODE_HASH_SECRET", "").strip(),
            python_api_key=os.getenv("PYTHON_API_KEY", "").strip() or None,
            allowed_origins=allowed_origins,
        )


def api_error(
    status_code: int,
    code: str,
    message: str,
    details: Any = None,
) -> JSONResponse:
    error: dict[str, Any] = {"code": code, "message": message}
    if details is not None:
        error["details"] = details
    return JSONResponse(status_code=status_code, content={"error": error})


def now_ms() -> int:
    return int(time.time() * 1000)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_email(email: str) -> str:
    return email.strip().lower()


def generate_otp_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def generate_access_code() -> str:
    groups = [
        "".join(secrets.choice(CODE_ALPHABET) for _ in range(4))
        for _ in range(3)
    ]
    return f"FLYIG-{groups[0]}-{groups[1]}-{groups[2]}"


def hash_otp(email_normalized: str, code: str, secret: str) -> str:
    msg = f"otp:v1:{email_normalized}:{code}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, sha256).hexdigest()


def hash_access_code(access_code: str, secret: str) -> str:
    """Matches commit 2c40466 `hashAccessCode` format for Supabase redemption compatibility."""
    msg = f"code:v1:{access_code.strip().upper()}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, sha256).hexdigest()


def redact_secrets(raw: str, secrets_list: list[str]) -> str:
    cleaned = raw
    for secret in secrets_list:
        if secret:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    return " ".join(cleaned.split())[:240]


def send_gmail_smtp(
    settings: Settings,
    *,
    to_email: str,
    subject: str,
    text_body: str,
    html_body: str,
    smtp_factory: Callable[..., smtplib.SMTP_SSL] = smtplib.SMTP_SSL,
) -> None:
    if not settings.gmail_user or not settings.gmail_app_password:
        raise RuntimeError(
            "Gmail SMTP credentials (GMAIL_USER / GMAIL_APP_PASSWORD) are not configured."
        )

    app_password_clean = settings.gmail_app_password.replace(" ", "")
    msg = EmailMessage()
    msg["From"] = formataddr((settings.email_app_name, settings.gmail_user))
    msg["To"] = to_email
    msg["Subject"] = subject
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype="html")

    redact_list = [settings.gmail_app_password, app_password_clean, settings.gmail_user]

    try:
        with smtp_factory("smtp.gmail.com", 465, timeout=15) as server:
            server.login(settings.gmail_user, app_password_clean)
            server.send_message(msg)
    except Exception as exc:
        safe_msg = redact_secrets(str(exc), redact_list)
        raise RuntimeError(f"Gmail SMTP error: {safe_msg}") from exc


def build_otp_email(full_name: str, otp_code: str, app_name: str) -> tuple[str, str, str]:
    safe_name = html.escape(full_name.strip())
    safe_code = html.escape(otp_code)
    subject = f"{otp_code} is your {app_name} verification code"
    text = (
        f"Hi {full_name.strip()},\n\n"
        f"Your {app_name} Founding Access verification code is: {otp_code}\n\n"
        f"This code expires in {OTP_TTL_SECONDS // 60} minutes.\n"
        f"If you did not request this, you can safely ignore this email.\n"
    )
    html_body = (
        "<div style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;"
        "max-width:480px;margin:0 auto;padding:32px 24px;color:#05070a;\">"
        f"<p style=\"font-size:12px;letter-spacing:0.14em;text-transform:uppercase;"
        f"color:#4f6277;margin:0 0 18px;\">{html.escape(app_name)} · Verification</p>"
        f"<p style=\"font-size:16px;line-height:1.5;margin:0 0 18px;\">Hi {safe_name},</p>"
        "<p style=\"font-size:14px;line-height:1.6;color:#27384b;margin:0 0 20px;\">"
        "Use this 6-digit code to verify your email address:</p>"
        "<div style=\"font-size:32px;font-weight:600;letter-spacing:0.24em;"
        "padding:18px 20px;border-radius:12px;background:#f3f8fc;"
        f"border:1px solid #d9e7f5;text-align:center;margin:0 0 20px;\">{safe_code}</div>"
        "<p style=\"font-size:13px;line-height:1.5;color:#4f6277;margin:0;\">"
        f"Valid for {OTP_TTL_SECONDS // 60} minutes. Never share this code with anyone.</p>"
        "</div>"
    )
    return subject, text, html_body


def build_confirmation_email(
    full_name: str, access_code: str, app_name: str
) -> tuple[str, str, str]:
    safe_name = html.escape(full_name.strip())
    safe_code = html.escape(access_code)
    subject = f"Welcome to {app_name} — Your Founding Access Code"
    text = (
        f"Welcome, {full_name.strip()}!\n\n"
        f"Your email has been verified and your {app_name} Founding Access is reserved.\n\n"
        f"Access Code: {access_code}\n\n"
        f"Terms: {BENEFIT_TERMS_SHORT}\n"
    )
    html_body = (
        "<div style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;"
        "max-width:480px;margin:0 auto;padding:32px 24px;color:#05070a;\">"
        f"<p style=\"font-size:12px;letter-spacing:0.14em;text-transform:uppercase;"
        f"color:#4f6277;margin:0 0 18px;\">{html.escape(app_name)} · Founding Member</p>"
        f"<h2 style=\"font-size:22px;font-weight:600;margin:0 0 12px;\">Welcome, {safe_name}</h2>"
        "<p style=\"font-size:14px;line-height:1.6;color:#27384b;margin:0 0 20px;\">"
        "Your Founding Access is confirmed. Save your single-use code below:</p>"
        "<div style=\"font-size:18px;font-weight:600;letter-spacing:0.1em;"
        "padding:16px 18px;border-radius:12px;background:#f3f8fc;"
        f"border:1px solid #d9e7f5;text-align:center;margin:0 0 20px;\">{safe_code}</div>"
        f"<p style=\"font-size:12px;line-height:1.5;color:#4f6277;margin:0;\">{html.escape(BENEFIT_TERMS_SHORT)}</p>"
        "</div>"
    )
    return subject, text, html_body


def check_rate_limit(
    redis_client: RedisLike,
    *,
    scope: str,
    identifier: str,
    limit: int,
    window_seconds: int,
) -> tuple[bool, int]:
    key = f"flyig:rl:{scope}:{identifier}"
    res = redis_client.eval(RATE_LIMIT_LUA, 1, key, window_seconds)
    current = int(res[0])
    ttl = max(1, int(res[1]))
    if current > limit:
        return False, ttl
    return True, 0


def create_app(
    settings: Settings | None = None,
    redis_client: RedisLike | None = None,
    database: FoundingDatabase | None = None,
    smtp_factory: Callable[..., smtplib.SMTP_SSL] = smtplib.SMTP_SSL,
    clock_ms_fn: Callable[[], int] = now_ms,
) -> FastAPI:
    cfg = settings or Settings.from_env()
    config_error: ConfigurationError | None = None
    try:
        cfg.validate()
    except ConfigurationError as exc:
        config_error = exc

    rdb: RedisLike | None = redis_client
    if rdb is None and cfg.redis_url:
        rdb = redis.from_url(
            cfg.redis_url,
            decode_responses=True,
            socket_timeout=5,
            socket_connect_timeout=5,
        )

    db: FoundingDatabase | None = database
    if db is None and cfg.supabase_url and cfg.supabase_service_role_key:
        db = SupabaseFoundingDatabase.from_credentials(
            url=cfg.supabase_url,
            service_role_key=cfg.supabase_service_role_key,
        )

    app = FastAPI(title="Flyig Verification API", version="2.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.allowed_origins),
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "X-API-Key"],
    )

    def ensure_ready() -> JSONResponse | None:
        if config_error is not None:
            return api_error(503, "SERVICE_NOT_CONFIGURED", str(config_error))
        if rdb is None or db is None:
            return api_error(
                503,
                "SERVICE_NOT_CONFIGURED",
                "Redis or Supabase configuration is missing on the server.",
            )
        return None

    def authorize(request: Request) -> JSONResponse | None:
        if not cfg.python_api_key:
            return api_error(
                503,
                "SERVICE_NOT_CONFIGURED",
                "PYTHON_API_KEY is not configured.",
            )
        supplied = request.headers.get("x-api-key", "").strip()
        if not supplied or not hmac.compare_digest(supplied, cfg.python_api_key):
            return api_error(401, "UNAUTHORIZED", "Invalid API key.")
        return None

    @app.get("/health")
    def health() -> JSONResponse:
        redis_ok = False
        supabase_ok = False

        if rdb is not None:
            try:
                rdb.ping()
                redis_ok = True
            except Exception:
                redis_ok = False

        if db is not None:
            try:
                db.ping()
                supabase_ok = True
            except Exception:
                supabase_ok = False

        configured = config_error is None
        all_ok = configured and redis_ok and supabase_ok
        return JSONResponse(
            status_code=200 if all_ok else 503,
            content={
                "ok": all_ok,
                "configured": configured,
                "redis": "connected" if redis_ok else "unreachable",
                "supabase": "connected" if supabase_ok else "unreachable",
                "emailAppName": cfg.email_app_name,
            },
        )

    @app.post("/otp/request")
    async def request_otp(request: Request) -> JSONResponse:
        ready_err = ensure_ready()
        if ready_err is not None:
            return ready_err

        auth_err = authorize(request)
        if auth_err is not None:
            return auth_err

        assert rdb is not None and db is not None

        if clock_ms_fn() >= TARGET_TIMESTAMP_MS:
            return api_error(
                410,
                "DEADLINE_PASSED",
                "The Founding Access window closed when the countdown reached zero.",
            )

        try:
            body = await request.json()
        except Exception:
            return api_error(400, "INVALID_JSON", "Request body must be valid JSON.")

        full_name = str(body.get("fullName", "")).strip()
        email = normalize_email(str(body.get("email", "")))
        client_ip = str(
            body.get("clientIp") or (request.client.host if request.client else "unknown")
        )

        if len(full_name) < 2 or len(full_name) > 100:
            return api_error(422, "VALIDATION_ERROR", "Please enter your full name.")
        if not EMAIL_PATTERN.match(email) or len(email) > 254:
            return api_error(
                422, "VALIDATION_ERROR", "Please enter a valid email address."
            )

        # 1. Check permanent Supabase state first:
        #    - verified / redeemed -> reject duplicate (never overwrite)
        #    - pending / None      -> eligible to receive OTP cleanly in Redis
        try:
            existing_status = db.get_registration_status(email)
        except Exception as exc:
            print(f"[otp/request] Supabase lookup error: {exc}")
            return api_error(
                503, "DATABASE_ERROR", "Unable to verify registration eligibility."
            )

        if existing_status in ("verified", "redeemed"):
            return api_error(
                409,
                "ALREADY_REGISTERED",
                "This email has already claimed Founding Access.",
            )

        otp_key = f"flyig:otp:{email}"
        cooldown_key = f"flyig:cooldown:{email}"
        cooldown_token = secrets.token_hex(16)

        try:
            # 2. Ephemeral rate limits in Redis
            allowed_ip, retry_ip = check_rate_limit(
                rdb, scope="req_ip", identifier=client_ip, limit=12, window_seconds=900
            )
            if not allowed_ip:
                return api_error(
                    429,
                    "RATE_LIMITED",
                    f"Too many verification requests. Try again in {retry_ip}s.",
                    {"retryAfterSeconds": retry_ip},
                )

            allowed_email, retry_email = check_rate_limit(
                rdb, scope="req_email", identifier=email, limit=5, window_seconds=900
            )
            if not allowed_email:
                return api_error(
                    429,
                    "RATE_LIMITED",
                    f"Too many codes requested for this email. Wait {retry_email}s.",
                    {"retryAfterSeconds": retry_email},
                )

            # 3. Atomic resend cooldown claim (`SET ... EX 60 NX`) fixes concurrent resend races
            cooldown_acquired = bool(
                rdb.set(cooldown_key, cooldown_token, ex=OTP_RESEND_COOLDOWN_SECONDS, nx=True)
            )
            if not cooldown_acquired:
                remaining = max(1, int(rdb.ttl(cooldown_key)))
                return api_error(
                    429,
                    "RESEND_COOLDOWN",
                    f"Please wait {remaining}s before requesting another code.",
                    {"retryAfterSeconds": remaining},
                )

            # 4. Write ephemeral HMAC-hashed OTP challenge to Redis (10-min TTL)
            otp_code = generate_otp_code()
            otp_hash = hash_otp(email, otp_code, cfg.otp_secret)
            rdb.eval(
                ISSUE_OTP_LUA,
                1,
                otp_key,
                full_name,
                otp_hash,
                str(OTP_MAX_ATTEMPTS),
                str(clock_ms_fn()),
                str(OTP_TTL_SECONDS),
            )
        except redis.RedisError as exc:
            print(f"[otp/request] Redis error: {exc}")
            return api_error(503, "REDIS_ERROR", "Temporary verification store unavailable.")

        # 5. Send real OTP email via Gmail SMTP; roll back Redis keys if SMTP fails
        subject, text_body, html_body = build_otp_email(
            full_name, otp_code, cfg.email_app_name
        )
        try:
            send_gmail_smtp(
                cfg,
                to_email=email,
                subject=subject,
                text_body=text_body,
                html_body=html_body,
                smtp_factory=smtp_factory,
            )
        except Exception as smtp_exc:
            print(f"[otp/request] SMTP failure: {smtp_exc}")
            try:
                rdb.eval(RELEASE_ON_SMTP_FAIL_LUA, 2, otp_key, cooldown_key, cooldown_token)
            except redis.RedisError:
                pass
            return api_error(
                502,
                "EMAIL_DELIVERY_FAILED",
                "We could not deliver the verification email right now. Please try again shortly.",
            )

        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "email": email,
                "expiresInSeconds": OTP_TTL_SECONDS,
                "resendCooldownSeconds": OTP_RESEND_COOLDOWN_SECONDS,
            },
        )

    @app.post("/otp/verify")
    async def verify_otp(request: Request) -> JSONResponse:
        ready_err = ensure_ready()
        if ready_err is not None:
            return ready_err

        auth_err = authorize(request)
        if auth_err is not None:
            return auth_err

        assert rdb is not None and db is not None

        if clock_ms_fn() >= TARGET_TIMESTAMP_MS:
            return api_error(
                410,
                "DEADLINE_PASSED",
                "The Founding Access window closed when the countdown reached zero.",
            )

        try:
            body = await request.json()
        except Exception:
            return api_error(400, "INVALID_JSON", "Request body must be valid JSON.")

        email = normalize_email(str(body.get("email", "")))
        code = str(body.get("code", "")).strip()
        client_ip = str(
            body.get("clientIp") or (request.client.host if request.client else "unknown")
        )

        if not EMAIL_PATTERN.match(email) or not re.match(r"^\d{6}$", code):
            return api_error(
                422,
                "VALIDATION_ERROR",
                "Enter the 6-digit verification code from your email.",
            )

        otp_key = f"flyig:otp:{email}"
        cooldown_key = f"flyig:cooldown:{email}"
        lock_key = f"flyig:verify_lock:{email}"
        lock_token = secrets.token_hex(16)
        supplied_hash = hash_otp(email, code, cfg.otp_secret)

        try:
            allowed_ip, retry_ip = check_rate_limit(
                rdb, scope="ver_ip", identifier=client_ip, limit=20, window_seconds=900
            )
            if not allowed_ip:
                return api_error(
                    429,
                    "RATE_LIMITED",
                    f"Too many verification attempts. Wait {retry_ip}s.",
                    {"retryAfterSeconds": retry_ip},
                )

            # Atomic Redis attempt increment / expiry check / verification lock claim.
            # Note: `otp_key` stays in Redis until Supabase persistence succeeds or rejects!
            claim = rdb.eval(
                VERIFY_CLAIM_LUA,
                2,
                otp_key,
                lock_key,
                supplied_hash,
                lock_token,
                str(VERIFY_LOCK_TTL_SECONDS),
            )
        except redis.RedisError as exc:
            print(f"[otp/verify] Redis error: {exc}")
            return api_error(503, "REDIS_ERROR", "Temporary verification store unavailable.")

        claim_status = str(claim[0])
        attempts_remaining = int(claim[1])
        claimed_full_name = str(claim[2])
        claimed_hash = str(claim[3])

        if claim_status == "OTP_MISSING":
            return api_error(
                404,
                "OTP_NOT_FOUND",
                "No active verification code was found. Please request a new code.",
            )
        if claim_status == "OTP_EXPIRED":
            return api_error(
                410,
                "OTP_EXPIRED",
                "This verification code has expired. Please request a new one.",
            )
        if claim_status == "OTP_LOCKED":
            return api_error(
                429,
                "OTP_LOCKED",
                "Too many incorrect attempts. Please request a new verification code.",
            )
        if claim_status == "OTP_INVALID":
            return api_error(
                401,
                "OTP_INVALID",
                (
                    f"Incorrect code. {attempts_remaining} attempt"
                    f"{'' if attempts_remaining == 1 else 's'} remaining."
                ),
                {"attemptsRemaining": attempts_remaining},
            )
        if claim_status == "VERIFY_IN_PROGRESS":
            return api_error(
                409,
                "VERIFY_IN_PROGRESS",
                "Verification is already in progress. Please wait a moment.",
            )

        if not hmac.compare_digest(claimed_hash, supplied_hash):
            try:
                rdb.eval(RELEASE_VERIFY_LOCK_LUA, 1, lock_key, lock_token)
            except redis.RedisError:
                pass
            return api_error(401, "OTP_INVALID", "Incorrect verification code.")

        # Persist permanently in Supabase via idempotent RPC (`finalize_founding_verification`).
        # Preserves OTP in Redis if DB raises a transient error so user can safely retry!
        access_code = ""
        db_result = None
        try:
            for _ in range(2):
                candidate_code = generate_access_code()
                candidate_hash = hash_access_code(
                    candidate_code, cfg.access_code_hash_secret
                )
                candidate_last4 = candidate_code[-4:]
                attempt = db.finalize_verified_registration(
                    email_normalized=email,
                    email_display=email,
                    full_name=claimed_full_name,
                    access_code_hash=candidate_hash,
                    access_code_last4=candidate_last4,
                    benefit_terms_version=BENEFIT_TERMS_VERSION,
                    deadline_iso=TARGET_DEADLINE_ISO,
                )
                if attempt.result_code != "ACCESS_CODE_COLLISION":
                    access_code = candidate_code
                    db_result = attempt
                    break
        except Exception as db_exc:
            print(f"[otp/verify] Supabase finalize error (preserving Redis OTP): {db_exc}")
            try:
                rdb.eval(RELEASE_VERIFY_LOCK_LUA, 1, lock_key, lock_token)
            except redis.RedisError:
                pass
            return api_error(
                503,
                "DATABASE_ERROR",
                "Could not save your verification right now. Please retry with the same code.",
            )

        if db_result is None or db_result.result_code == "ACCESS_CODE_COLLISION":
            try:
                rdb.eval(RELEASE_VERIFY_LOCK_LUA, 1, lock_key, lock_token)
            except redis.RedisError:
                pass
            return api_error(
                503,
                "DATABASE_ERROR",
                "Could not issue a unique access code right now. Please retry.",
            )

        # Supabase reached a terminal state -> consume temporary Redis OTP/cooldown/lock
        try:
            rdb.eval(
                CONSUME_CHALLENGE_LUA,
                3,
                otp_key,
                cooldown_key,
                lock_key,
                lock_token,
            )
        except redis.RedisError:
            pass

        if db_result.result_code == "DEADLINE_PASSED":
            return api_error(
                410,
                "DEADLINE_PASSED",
                "The Founding Access window closed before verification completed.",
            )

        if db_result.result_code == "ALREADY_VERIFIED":
            return api_error(
                409,
                "ALREADY_REGISTERED",
                "This email has already claimed Founding Access.",
            )

        registration_id = str(db_result.registration_id)
        verified_full_name = db_result.full_name or claimed_full_name
        verified_email = db_result.email_display or email
        verified_at_iso = db_result.verified_at or utc_now_iso()

        # Confirmation email failure NEVER invalidates a verified registration
        email_delivery: dict[str, Any] = {"status": "sent"}
        try:
            subject, text_body, html_body = build_confirmation_email(
                verified_full_name, access_code, cfg.email_app_name
            )
            send_gmail_smtp(
                cfg,
                to_email=verified_email,
                subject=subject,
                text_body=text_body,
                html_body=html_body,
                smtp_factory=smtp_factory,
            )
            try:
                db.update_email_delivery_status(
                    registration_id=registration_id,
                    status="sent",
                    provider="gmail",
                    error=None,
                    sent_at_iso=utc_now_iso(),
                )
            except Exception as status_exc:
                print(f"[otp/verify] non-fatal email_delivery_status update failure: {status_exc}")
        except Exception as smtp_exc:
            print(f"[otp/verify] confirmation SMTP failure: {smtp_exc}")
            safe_reason = str(smtp_exc)[:200]
            try:
                db.update_email_delivery_status(
                    registration_id=registration_id,
                    status="failed",
                    provider="gmail",
                    error=safe_reason,
                    sent_at_iso=None,
                )
            except Exception as status_exc:
                print(f"[otp/verify] non-fatal email_delivery_status update failure: {status_exc}")
            email_delivery = {
                "status": "failed",
                "error": (
                    "Your access is reserved, but we couldn’t deliver the confirmation "
                    "email. Please copy and save your code now."
                ),
            }

        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "registrationId": registration_id,
                "member": {
                    "fullName": verified_full_name,
                    "email": verified_email,
                    "status": "FOUNDING_MEMBER",
                    "accessCode": access_code,
                    "benefitTermsVersion": BENEFIT_TERMS_VERSION,
                    "benefitsSummary": BENEFIT_TERMS_SHORT,
                    "verifiedAt": verified_at_iso,
                    "emailDelivery": email_delivery,
                },
            },
        )

    return app


app = create_app()
