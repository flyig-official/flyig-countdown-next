"""
Flyig Email Verification Service (Python + Redis + Gmail SMTP).

Handles simple, secure Founding Access registration:
  1. Stores temporary OTP challenges, cooldowns, and rate limits in Redis with TTLs.
  2. Sends 6-digit OTP and confirmation emails directly via Gmail SMTP (port 465 SSL).
  3. Persists verified Founding Members and unique access codes in Redis.
"""

from __future__ import annotations

import hmac
import html
import json
import os
import re
import secrets
import smtplib
import time
from dataclasses import dataclass
from email.message import EmailMessage
from email.utils import formataddr
from hashlib import sha256
from typing import Any, Callable, Protocol

from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import redis

load_dotenv()

OTP_LENGTH = 6
OTP_TTL_SECONDS = 600  # 10 minutes
OTP_RESEND_COOLDOWN_SECONDS = 60  # 60 seconds
OTP_MAX_ATTEMPTS = 5
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
TARGET_TIMESTAMP_MS = 1798849800000  # Jan 2, 2027 06:00:00 IST (00:30:00 UTC)
BENEFIT_TERMS_VERSION = "v1-founding-fair-use"
BENEFIT_TERMS_SHORT = (
    "Lifetime core platform access for verified pre-zero members. "
    "AI usage is subject to a defined monthly fair-use allowance—not unlimited AI usage."
)
EMAIL_PATTERN = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


class RedisLike(Protocol):
    """Minimal Redis interface used by the verification service (allows test doubles)."""

    def ping(self) -> Any: ...
    def get(self, name: str) -> Any: ...
    def set(
        self,
        name: str,
        value: str,
        ex: int | None = None,
        nx: bool = False,
    ) -> Any: ...
    def delete(self, *names: str) -> Any: ...
    def ttl(self, name: str) -> int: ...
    def incr(self, name: str) -> int: ...
    def expire(self, name: str, time: int) -> Any: ...


@dataclass(frozen=True)
class Settings:
    redis_url: str
    email_app_name: str
    gmail_user: str
    gmail_app_password: str
    otp_secret: str
    python_api_key: str | None
    allowed_origins: tuple[str, ...]

    @classmethod
    def from_env(cls) -> "Settings":
        redis_url = os.getenv("REDIS_URL", "redis://127.0.0.1:6379/0").strip()
        email_app_name = os.getenv("EMAIL_APP_NAME", "Flyig").strip() or "Flyig"
        gmail_user = os.getenv("GMAIL_USER", "").strip()
        gmail_app_password = os.getenv("GMAIL_APP_PASSWORD", "").strip()
        otp_secret = os.getenv("OTP_SECRET", "").strip() or "flyig-dev-otp-secret"
        api_key = os.getenv("PYTHON_API_KEY", "").strip() or None
        raw_origins = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000")
        allowed_origins = tuple(
            origin.strip() for origin in raw_origins.split(",") if origin.strip()
        )
        return cls(
            redis_url=redis_url,
            email_app_name=email_app_name,
            gmail_user=gmail_user,
            gmail_app_password=gmail_app_password,
            otp_secret=otp_secret,
            python_api_key=api_key,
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
    count = int(redis_client.incr(key))
    if count == 1:
        redis_client.expire(key, window_seconds)
    if count > limit:
        retry = max(1, int(redis_client.ttl(key)))
        return False, retry
    return True, 0


def create_app(
    settings: Settings | None = None,
    redis_client: RedisLike | None = None,
    smtp_factory: Callable[..., smtplib.SMTP_SSL] = smtplib.SMTP_SSL,
    clock_ms_fn: Callable[[], int] = now_ms,
) -> FastAPI:
    cfg = settings or Settings.from_env()
    rdb: RedisLike = redis_client or redis.from_url(
        cfg.redis_url,
        decode_responses=True,
        socket_timeout=5,
        socket_connect_timeout=5,
    )

    app = FastAPI(title="Flyig Verification API", version="1.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.allowed_origins),
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "X-API-Key"],
    )

    def authorize(request: Request) -> JSONResponse | None:
        if not cfg.python_api_key:
            return None
        supplied = request.headers.get("x-api-key", "").strip()
        if not supplied or not hmac.compare_digest(supplied, cfg.python_api_key):
            return api_error(401, "UNAUTHORIZED", "Invalid API key.")
        return None

    @app.get("/health")
    def health() -> JSONResponse:
        try:
            rdb.ping()
            redis_ok = True
        except Exception:
            redis_ok = False
        smtp_configured = bool(cfg.gmail_user and cfg.gmail_app_password)
        status_code = 200 if redis_ok else 503
        return JSONResponse(
            status_code=status_code,
            content={
                "ok": redis_ok,
                "redis": "connected" if redis_ok else "unreachable",
                "smtpConfigured": smtp_configured,
                "emailAppName": cfg.email_app_name,
            },
        )

    @app.post("/otp/request")
    async def request_otp(request: Request) -> JSONResponse:
        auth_err = authorize(request)
        if auth_err is not None:
            return auth_err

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
        client_ip = str(body.get("clientIp") or (request.client.host if request.client else "unknown"))

        if len(full_name) < 2 or len(full_name) > 100:
            return api_error(422, "VALIDATION_ERROR", "Please enter your full name.")
        if not EMAIL_PATTERN.match(email) or len(email) > 254:
            return api_error(422, "VALIDATION_ERROR", "Please enter a valid email address.")

        try:
            # 1. Duplicate verified registration guard
            if rdb.get(f"flyig:member:{email}") is not None:
                return api_error(
                    409,
                    "ALREADY_REGISTERED",
                    "This email has already claimed Founding Access.",
                )

            # 2. Redis rate limits (per IP & per email)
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

            # 3. 60-second resend cooldown in Redis
            cooldown_key = f"flyig:cooldown:{email}"
            if rdb.get(cooldown_key) is not None:
                remaining = max(1, int(rdb.ttl(cooldown_key)))
                return api_error(
                    429,
                    "RESEND_COOLDOWN",
                    f"Please wait {remaining}s before requesting another code.",
                    {"retryAfterSeconds": remaining},
                )

            # 4. Generate OTP, hash with HMAC, store in Redis with 10-min TTL
            otp_code = generate_otp_code()
            otp_key = f"flyig:otp:{email}"
            otp_record = json.dumps(
                {
                    "fullName": full_name,
                    "otpHash": hash_otp(email, otp_code, cfg.otp_secret),
                    "attempts": 0,
                    "maxAttempts": OTP_MAX_ATTEMPTS,
                    "createdAtMs": clock_ms_fn(),
                }
            )
            rdb.set(otp_key, otp_record, ex=OTP_TTL_SECONDS)
            rdb.set(cooldown_key, "1", ex=OTP_RESEND_COOLDOWN_SECONDS)

            # 5. Send real OTP email via Gmail SMTP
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
                # Roll back undelivered challenge & cooldown so user can retry immediately
                rdb.delete(otp_key, cooldown_key)
                print(f"[otp/request] SMTP failure: {smtp_exc}")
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
        except redis.RedisError as exc:
            print(f"[otp/request] Redis error: {exc}")
            return api_error(503, "DATABASE_ERROR", "Redis database error. Please retry.")

    @app.post("/otp/verify")
    async def verify_otp(request: Request) -> JSONResponse:
        auth_err = authorize(request)
        if auth_err is not None:
            return auth_err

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
        client_ip = str(body.get("clientIp") or (request.client.host if request.client else "unknown"))

        if not EMAIL_PATTERN.match(email) or not re.match(r"^\d{6}$", code):
            return api_error(
                422,
                "VALIDATION_ERROR",
                "Enter the 6-digit verification code from your email.",
            )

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

            member_key = f"flyig:member:{email}"
            if rdb.get(member_key) is not None:
                return api_error(
                    409,
                    "ALREADY_REGISTERED",
                    "This email has already claimed Founding Access.",
                )

            otp_key = f"flyig:otp:{email}"
            raw_otp = rdb.get(otp_key)
            if raw_otp is None:
                return api_error(
                    404,
                    "OTP_NOT_FOUND",
                    "No active verification code was found or it expired. Please request a new code.",
                )

            challenge = json.loads(raw_otp)
            expected_hash = str(challenge["otpHash"])
            supplied_hash = hash_otp(email, code, cfg.otp_secret)

            if not hmac.compare_digest(expected_hash, supplied_hash):
                attempts = int(challenge.get("attempts", 0)) + 1
                max_attempts = int(challenge.get("maxAttempts", OTP_MAX_ATTEMPTS))
                if attempts >= max_attempts:
                    rdb.delete(otp_key)
                    return api_error(
                        429,
                        "OTP_LOCKED",
                        "Too many incorrect attempts. Please request a new verification code.",
                    )
                challenge["attempts"] = attempts
                remaining_ttl = max(1, int(rdb.ttl(otp_key)))
                rdb.set(otp_key, json.dumps(challenge), ex=remaining_ttl)
                remaining = max_attempts - attempts
                return api_error(
                    401,
                    "OTP_INVALID",
                    f"Incorrect code. {remaining} attempt{'s' if remaining == 1 else 's'} remaining.",
                    {"attemptsRemaining": remaining},
                )

            # Generate unique Founding Access Code and store verified member atomically with NX
            registration_id = secrets.token_hex(16)
            access_code = generate_access_code()
            verified_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            full_name = str(challenge["fullName"])

            member_payload: dict[str, Any] = {
                "id": registration_id,
                "fullName": full_name,
                "email": email,
                "status": "FOUNDING_MEMBER",
                "accessCode": access_code,
                "benefitTermsVersion": BENEFIT_TERMS_VERSION,
                "benefitsSummary": BENEFIT_TERMS_SHORT,
                "verifiedAt": verified_at,
            }

            inserted = rdb.set(member_key, json.dumps(member_payload), nx=True)
            if not inserted:
                return api_error(
                    409,
                    "ALREADY_REGISTERED",
                    "This email has already claimed Founding Access.",
                )

            rdb.set(f"flyig:code:{access_code}", email)
            rdb.delete(otp_key, f"flyig:cooldown:{email}")

            # Send confirmation email with access code via Gmail SMTP
            email_delivery: dict[str, Any] = {"status": "sent"}
            try:
                subject, text_body, html_body = build_confirmation_email(
                    full_name, access_code, cfg.email_app_name
                )
                send_gmail_smtp(
                    cfg,
                    to_email=email,
                    subject=subject,
                    text_body=text_body,
                    html_body=html_body,
                    smtp_factory=smtp_factory,
                )
            except Exception as smtp_exc:
                print(f"[otp/verify] confirmation SMTP failure: {smtp_exc}")
                email_delivery = {
                    "status": "failed",
                    "error": (
                        "Your access is reserved, but we couldn’t deliver the confirmation "
                        "email. Please copy and save your code now."
                    ),
                }

            member_payload["emailDelivery"] = email_delivery
            rdb.set(member_key, json.dumps(member_payload))

            return JSONResponse(
                status_code=200,
                content={
                    "ok": True,
                    "registrationId": registration_id,
                    "member": {
                        "fullName": full_name,
                        "email": email,
                        "status": "FOUNDING_MEMBER",
                        "accessCode": access_code,
                        "benefitTermsVersion": BENEFIT_TERMS_VERSION,
                        "benefitsSummary": BENEFIT_TERMS_SHORT,
                        "verifiedAt": verified_at,
                        "emailDelivery": email_delivery,
                    },
                },
            )
        except redis.RedisError as exc:
            print(f"[otp/verify] Redis error: {exc}")
            return api_error(503, "DATABASE_ERROR", "Redis database error. Please retry.")

    return app


app = create_app()
