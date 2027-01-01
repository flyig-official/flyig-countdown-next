"""Unit & integration tests for Flyig Python backend (Redis + Supabase + Gmail SMTP)."""

from __future__ import annotations

import concurrent.futures
import hmac
import smtplib
import sys
import threading
import time
import unittest
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app as backend  # noqa: E402
from database import FinalizeVerificationResult  # noqa: E402


class FakeRedis:
    """Thread-safe in-memory Redis double implementing atomic Lua ops, Hashes, and TTL."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.strings: dict[str, tuple[str, float | None]] = {}
        self.hashes: dict[str, tuple[dict[str, str], float | None]] = {}
        self.now_fn = time.time

    def _purge(self, name: str) -> None:
        now = self.now_fn()
        if name in self.strings:
            _, exp = self.strings[name]
            if exp is not None and now >= exp:
                del self.strings[name]
        if name in self.hashes:
            _, exp = self.hashes[name]
            if exp is not None and now >= exp:
                del self.hashes[name]

    def expire_key_now(self, name: str) -> None:
        with self._lock:
            self.strings.pop(name, None)
            self.hashes.pop(name, None)

    def keys_snapshot(self) -> list[str]:
        with self._lock:
            return sorted(set(self.strings.keys()) | set(self.hashes.keys()))

    def ping(self) -> bool:
        return True

    def set(
        self,
        name: str,
        value: str,
        ex: int | None = None,
        nx: bool = False,
    ) -> bool:
        with self._lock:
            self._purge(name)
            if nx and (name in self.strings or name in self.hashes):
                return False
            exp = None if ex is None else self.now_fn() + ex
            self.hashes.pop(name, None)
            self.strings[name] = (value, exp)
            return True

    def ttl(self, name: str) -> int:
        with self._lock:
            self._purge(name)
            entry = self.strings.get(name) or self.hashes.get(name)
            if entry is None:
                return -2
            _, exp = entry
            if exp is None:
                return -1
            return max(1, int(exp - self.now_fn()))

    def eval(self, script: str, numkeys: int, *keys_and_args: Any) -> Any:
        keys = list(keys_and_args[:numkeys])
        args = list(keys_and_args[numkeys:])
        with self._lock:
            for k in keys:
                self._purge(k)

            if script is backend.RATE_LIMIT_LUA:
                key = keys[0]
                window = int(args[0])
                entry = self.strings.get(key)
                current = 0 if entry is None else int(entry[0])
                current += 1
                exp = (
                    self.now_fn() + window
                    if entry is None or entry[1] is None
                    else entry[1]
                )
                self.strings[key] = (str(current), exp)
                ttl = max(1, int(exp - self.now_fn()))
                return [current, ttl]

            if script is backend.ISSUE_OTP_LUA:
                otp_key = keys[0]
                full_name, otp_hash, max_attempts, created_at_ms, ttl_s = args
                exp = self.now_fn() + int(ttl_s)
                self.strings.pop(otp_key, None)
                self.hashes[otp_key] = (
                    {
                        "full_name": str(full_name),
                        "otp_hash": str(otp_hash),
                        "attempts": "0",
                        "max_attempts": str(max_attempts),
                        "created_at_ms": str(created_at_ms),
                    },
                    exp,
                )
                return 1

            if script is backend.RELEASE_ON_SMTP_FAIL_LUA:
                otp_key, cooldown_key = keys
                token = str(args[0])
                self.hashes.pop(otp_key, None)
                self.strings.pop(otp_key, None)
                cd = self.strings.get(cooldown_key)
                if cd is not None and cd[0] == token:
                    del self.strings[cooldown_key]
                return 1

            if script is backend.VERIFY_CLAIM_LUA:
                otp_key, lock_key = keys
                supplied_hash, lock_token, lock_ttl = str(args[0]), str(args[1]), int(args[2])
                entry = self.hashes.get(otp_key)
                if entry is None:
                    return ["OTP_MISSING", 0, "", ""]
                fields, exp = entry
                if exp is not None and self.now_fn() >= exp:
                    del self.hashes[otp_key]
                    return ["OTP_EXPIRED", 0, "", ""]
                attempts = int(fields.get("attempts", "0"))
                max_attempts = int(fields.get("max_attempts", "5"))
                stored_hash = fields.get("otp_hash", "")
                full_name = fields.get("full_name", "")
                if attempts >= max_attempts:
                    del self.hashes[otp_key]
                    return ["OTP_LOCKED", 0, "", ""]
                if stored_hash != supplied_hash:
                    attempts += 1
                    fields["attempts"] = str(attempts)
                    if attempts >= max_attempts:
                        del self.hashes[otp_key]
                        return ["OTP_LOCKED", 0, "", ""]
                    return ["OTP_INVALID", max_attempts - attempts, "", ""]
                if lock_key in self.strings:
                    return ["VERIFY_IN_PROGRESS", 0, "", ""]
                self.strings[lock_key] = (lock_token, self.now_fn() + lock_ttl)
                return ["CLAIMED", 0, full_name, stored_hash]

            if script is backend.RELEASE_VERIFY_LOCK_LUA:
                lock_key = keys[0]
                token = str(args[0])
                cur = self.strings.get(lock_key)
                if cur is not None and cur[0] == token:
                    del self.strings[lock_key]
                return 1

            if script is backend.CONSUME_CHALLENGE_LUA:
                otp_key, cooldown_key, lock_key = keys
                token = str(args[0])
                self.hashes.pop(otp_key, None)
                self.strings.pop(cooldown_key, None)
                cur = self.strings.get(lock_key)
                if cur is not None and cur[0] == token:
                    del self.strings[lock_key]
                return 1

            raise NotImplementedError("Unsupported Lua script in FakeRedis")


class FakeSupabaseDatabase:
    """Thread-safe Supabase mock modeling `founding_registrations` & RPC locks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.rows_by_email: dict[str, dict[str, Any]] = {}
        self.fail_finalize: bool = False
        self.finalize_delay_s: float = 0.0
        self.deadline_passed: bool = False
        self.collision_count: int = 0
        self.post_lock_hook: Any = None

    def seed_row(self, row: dict[str, Any]) -> None:
        with self._lock:
            self.rows_by_email[row["email_normalized"]] = dict(row)

    def ping(self) -> None:
        return None

    def get_registration_status(self, email_normalized: str) -> str | None:
        with self._lock:
            row = self.rows_by_email.get(email_normalized)
            return None if row is None else str(row["status"])

    def finalize_verified_registration(
        self,
        *,
        email_normalized: str,
        email_display: str,
        full_name: str,
        access_code_hash: str,
        access_code_last4: str,
        benefit_terms_version: str,
        deadline_iso: str,
    ) -> FinalizeVerificationResult:
        if self.finalize_delay_s > 0:
            time.sleep(self.finalize_delay_s)

        with self._lock:
            if not deadline_iso or not deadline_iso.strip():
                raise ValueError("Invalid verification deadline parameter")
            parsed_deadline = datetime.fromisoformat(deadline_iso.replace("Z", "+00:00"))
            if parsed_deadline.tzinfo is None:
                raise ValueError("Invalid verification deadline parameter")

            if self.post_lock_hook is not None:
                self.post_lock_hook(self)

            if self.fail_finalize:
                raise RuntimeError("Simulated Supabase network failure")

            if self.deadline_passed:
                return FinalizeVerificationResult(result_code="DEADLINE_PASSED")

            if self.collision_count > 0:
                self.collision_count -= 1
                return FinalizeVerificationResult(result_code="ACCESS_CODE_COLLISION")

            for other in self.rows_by_email.values():
                if other.get("access_code_hash") == access_code_hash:
                    return FinalizeVerificationResult(result_code="ACCESS_CODE_COLLISION")

            verified_at = "2027-01-01T18:00:00+00:00"
            existing = self.rows_by_email.get(email_normalized)

            if existing is not None:
                if existing["status"] in ("verified", "redeemed"):
                    return FinalizeVerificationResult(
                        result_code="ALREADY_VERIFIED",
                        registration_id=existing["id"],
                        full_name=existing["full_name"],
                        email_display=existing["email_display"],
                        verified_at=existing.get("verified_at"),
                    )

                # Promote pending row while preserving id, occupation, phone, created_at
                existing.update(
                    {
                        "full_name": full_name,
                        "email_display": email_display,
                        "status": "verified",
                        "verified_at": verified_at,
                        "deadline_eligible": True,
                        "benefit_terms_version": benefit_terms_version,
                        "access_code_hash": access_code_hash,
                        "access_code_last4": access_code_last4,
                        "access_code_issued_at": verified_at,
                    }
                )
                return FinalizeVerificationResult(
                    result_code="VERIFIED",
                    registration_id=existing["id"],
                    full_name=full_name,
                    email_display=email_display,
                    verified_at=verified_at,
                )

            reg_id = f"uuid-{len(self.rows_by_email) + 1}"
            self.rows_by_email[email_normalized] = {
                "id": reg_id,
                "email_normalized": email_normalized,
                "email_display": email_display,
                "full_name": full_name,
                "status": "verified",
                "verified_at": verified_at,
                "deadline_eligible": True,
                "benefit_terms_version": benefit_terms_version,
                "access_code_hash": access_code_hash,
                "access_code_last4": access_code_last4,
                "access_code_issued_at": verified_at,
                "email_delivery_status": "not_sent",
            }
            return FinalizeVerificationResult(
                result_code="VERIFIED",
                registration_id=reg_id,
                full_name=full_name,
                email_display=email_display,
                verified_at=verified_at,
            )

    def update_email_delivery_status(
        self,
        *,
        registration_id: str,
        status: str,
        provider: str,
        error: str | None,
        sent_at_iso: str | None,
    ) -> None:
        with self._lock:
            for row in self.rows_by_email.values():
                if row["id"] == registration_id:
                    row["email_delivery_status"] = status
                    row["email_delivery_provider"] = provider
                    row["email_delivery_error"] = error
                    if sent_at_iso is not None:
                        row["email_sent_at"] = sent_at_iso


class FakeSmtpServer:
    sent_messages: list[dict[str, Any]] = []
    fail_next: bool = False
    logged_in_creds: tuple[str, str] | None = None

    def __init__(self, host: str, port: int, timeout: int = 15) -> None:
        self.host = host
        self.port = port
        self.timeout = timeout

    def __enter__(self) -> "FakeSmtpServer":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def login(self, user: str, password: str) -> None:
        if self.fail_next:
            raise RuntimeError(f"535 Invalid credentials for {password}")
        FakeSmtpServer.logged_in_creds = (user, password)

    def send_message(self, msg: Any) -> None:
        FakeSmtpServer.sent_messages.append(
            {
                "host": self.host,
                "port": self.port,
                "from": msg["From"],
                "to": msg["To"],
                "subject": msg["Subject"],
                "body": msg.get_body(preferencelist=("plain",)).get_content(),
            }
        )


def extract_otp_from_body(body: str) -> str:
    for token in body.replace("\n", " ").split():
        if token.isdigit() and len(token) == 6:
            return token
    raise AssertionError(f"No 6-digit OTP found in body: {body}")


class FlyigHybridBackendTests(unittest.TestCase):
    OTP_SECRET = "11" * 32
    ACCESS_SECRET = "22" * 32
    API_KEY = "33" * 32

    def setUp(self) -> None:
        FakeSmtpServer.sent_messages = []
        FakeSmtpServer.fail_next = False
        FakeSmtpServer.logged_in_creds = None

        self.redis = FakeRedis()
        self.db = FakeSupabaseDatabase()
        self.clock_ms = backend.TARGET_TIMESTAMP_MS - 3_600_000
        self.settings = backend.Settings(
            environment="production",
            redis_url="rediss://upstash.example:6379",
            supabase_url="https://example.supabase.co",
            supabase_service_role_key="service-role-secret",
            email_app_name="Flyig",
            gmail_user="flyig.test@gmail.com",
            gmail_app_password="abcd efgh ijkl mnop",
            otp_secret=self.OTP_SECRET,
            access_code_hash_secret=self.ACCESS_SECRET,
            python_api_key=self.API_KEY,
            allowed_origins=("http://localhost:3000",),
        )
        self.app = backend.create_app(
            settings=self.settings,
            redis_client=self.redis,
            database=self.db,
            smtp_factory=FakeSmtpServer,  # type: ignore[arg-type]
            clock_ms_fn=lambda: self.clock_ms,
        )
        self.client = TestClient(self.app)
        self.headers = {"X-API-Key": self.API_KEY}

    def test_requires_strong_production_secrets_and_api_key(self) -> None:
        weak_settings = backend.Settings(
            environment="production",
            redis_url="rediss://upstash.example:6379",
            supabase_url="https://example.supabase.co",
            supabase_service_role_key="service-role-secret",
            email_app_name="Flyig",
            gmail_user="flyig.test@gmail.com",
            gmail_app_password="abcd efgh ijkl mnop",
            otp_secret="short-weak",
            access_code_hash_secret="short-weak",
            python_api_key="short-key",
            allowed_origins=("http://localhost:3000",),
        )
        with self.assertRaises(backend.ConfigurationError):
            weak_settings.validate()

        health = self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["redis"], "connected")
        self.assertEqual(health.json()["supabase"], "connected")

        unauth = self.client.post(
            "/otp/request",
            json={"fullName": "Aarav", "email": "aarav@example.com"},
        )
        self.assertEqual(unauth.status_code, 401)

    def test_new_user_verification_uses_redis_ephemeral_and_supabase_hashed_code(self) -> None:
        req = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Aarav Patel", "email": "Aarav@Example.com"},
        )
        self.assertEqual(req.status_code, 200)

        # No Supabase row created before OTP verification finishes
        self.assertIsNone(self.db.get_registration_status("aarav@example.com"))

        # Redis has only ephemeral keys, zero permanent member/code keys
        otp = extract_otp_from_body(FakeSmtpServer.sent_messages[0]["body"])
        keys = self.redis.keys_snapshot()
        self.assertIn("flyig:otp:aarav@example.com", keys)
        self.assertIn("flyig:cooldown:aarav@example.com", keys)
        self.assertFalse(any("member" in k or "code" in k for k in keys))

        # Verify succeeds, persists hashed code in Supabase & removes Redis OTP
        ver = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "aarav@example.com", "code": otp},
        )
        self.assertEqual(ver.status_code, 200)
        member = ver.json()["member"]
        self.assertEqual(member["status"], "FOUNDING_MEMBER")
        self.assertEqual(member["benefitTermsVersion"], backend.BENEFIT_TERMS_VERSION)
        self.assertEqual(member["emailDelivery"]["status"], "sent")

        # Verify Supabase stored hashed code matching commit 2c40466 format (not plaintext!)
        row = self.db.rows_by_email["aarav@example.com"]
        self.assertEqual(row["status"], "verified")
        self.assertTrue(row["deadline_eligible"])
        expected_hash = hmac.new(
            self.ACCESS_SECRET.encode("utf-8"),
            f"code:v1:{member['accessCode']}".encode("utf-8"),
            sha256,
        ).hexdigest()
        self.assertEqual(row["access_code_hash"], expected_hash)
        self.assertEqual(row["access_code_last4"], member["accessCode"][-4:])
        self.assertNotIn(member["accessCode"], str(row))

        # Redis holds zero permanent member/code/otp data after verification
        remaining_keys = self.redis.keys_snapshot()
        self.assertFalse(any("otp" in k or "member" in k or "code" in k for k in remaining_keys))

    def test_existing_pending_row_promotes_and_verified_or_redeemed_never_overwrite(self) -> None:
        # Pre-seed 2 existing pending registrations + 1 verified + 1 redeemed
        self.db.seed_row(
            {
                "id": "pending-uuid-1",
                "email_normalized": "pending1@example.com",
                "email_display": "pending1@example.com",
                "full_name": "Pending One",
                "occupation": "Founder",
                "phone": "+919999999999",
                "status": "pending",
                "created_at": "2026-12-31T00:00:00+00:00",
            }
        )
        self.db.seed_row(
            {
                "id": "verified-uuid-1",
                "email_normalized": "verified@example.com",
                "email_display": "verified@example.com",
                "full_name": "Original Verified",
                "status": "verified",
                "access_code_hash": "keep-this-hash",
            }
        )
        self.db.seed_row(
            {
                "id": "redeemed-uuid-1",
                "email_normalized": "redeemed@example.com",
                "email_display": "redeemed@example.com",
                "full_name": "Original Redeemed",
                "status": "redeemed",
                "access_code_hash": "keep-redeemed-hash",
            }
        )

        # Pending user is eligible to request & verify OTP, preserving row metadata
        req = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Pending One Updated", "email": "pending1@example.com"},
        )
        self.assertEqual(req.status_code, 200)
        otp = extract_otp_from_body(FakeSmtpServer.sent_messages[0]["body"])

        ver = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "pending1@example.com", "code": otp},
        )
        self.assertEqual(ver.status_code, 200)
        self.assertEqual(ver.json()["registrationId"], "pending-uuid-1")
        promoted = self.db.rows_by_email["pending1@example.com"]
        self.assertEqual(promoted["status"], "verified")
        self.assertEqual(promoted["occupation"], "Founder")
        self.assertEqual(promoted["created_at"], "2026-12-31T00:00:00+00:00")

        # Duplicate / overwrite blocked for both verified and redeemed rows
        for protected_email in ("verified@example.com", "redeemed@example.com"):
            dup_req = self.client.post(
                "/otp/request",
                headers=self.headers,
                json={"fullName": "Attacker", "email": protected_email},
            )
            self.assertEqual(dup_req.status_code, 409)
            self.assertEqual(dup_req.json()["error"]["code"], "ALREADY_REGISTERED")

        self.assertEqual(self.db.rows_by_email["verified@example.com"]["full_name"], "Original Verified")
        self.assertEqual(self.db.rows_by_email["redeemed@example.com"]["full_name"], "Original Redeemed")

    def test_concurrent_resend_and_simultaneous_verification(self) -> None:
        # 5 concurrent /otp/request calls -> strictly 1 wins cooldown NX and sends 1 email
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            futures = [
                pool.submit(
                    self.client.post,
                    "/otp/request",
                    headers=self.headers,
                    json={"fullName": "Race User", "email": "race@example.com"},
                )
                for _ in range(5)
            ]
            statuses = sorted(f.result().status_code for f in futures)

        self.assertEqual(statuses, [200, 429, 429, 429, 429])
        self.assertEqual(len(FakeSmtpServer.sent_messages), 1)
        otp = extract_otp_from_body(FakeSmtpServer.sent_messages[0]["body"])

        # Slow down Supabase finalize slightly so concurrent verify calls overlap
        self.db.finalize_delay_s = 0.08
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            v_futures = [
                pool.submit(
                    self.client.post,
                    "/otp/verify",
                    headers=self.headers,
                    json={"email": "race@example.com", "code": otp},
                )
                for _ in range(3)
            ]
            v_statuses = sorted(f.result().status_code for f in v_futures)

        self.assertEqual(v_statuses.count(200), 1)
        self.assertTrue(all(code in (200, 409) for code in v_statuses))
        self.assertEqual(self.db.get_registration_status("race@example.com"), "verified")

    def test_expiration_lockout_and_deadline(self) -> None:
        self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Expire User", "email": "expire@example.com"},
        )
        # Expire Redis key immediately
        self.redis.expire_key_now("flyig:otp:expire@example.com")
        expired = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "expire@example.com", "code": "123456"},
        )
        self.assertEqual(expired.status_code, 404)

        # 5 wrong attempts lock out and delete OTP
        self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Lock User", "email": "lock@example.com"},
        )
        for _ in range(4):
            bad = self.client.post(
                "/otp/verify",
                headers=self.headers,
                json={"email": "lock@example.com", "code": "000000"},
            )
            self.assertEqual(bad.status_code, 401)
        locked = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "lock@example.com", "code": "000000"},
        )
        self.assertEqual(locked.status_code, 429)
        self.assertEqual(locked.json()["error"]["code"], "OTP_LOCKED")

        # Server deadline blocks post-zero verification
        self.clock_ms = backend.TARGET_TIMESTAMP_MS + 1000
        late = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Late", "email": "late@example.com"},
        )
        self.assertEqual(late.status_code, 410)

    def test_db_failure_preserves_otp_retry_and_smtp_failures(self) -> None:
        # 1. Request OTP SMTP failure rolls back Redis OTP + cooldown
        FakeSmtpServer.fail_next = True
        fail_req = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Retry User", "email": "retry@example.com"},
        )
        self.assertEqual(fail_req.status_code, 502)
        self.assertNotIn("flyig:otp:retry@example.com", self.redis.keys_snapshot())

        # 2. Succeed OTP send, then simulate Supabase DB failure during /otp/verify
        FakeSmtpServer.fail_next = False
        self.assertEqual(
            self.client.post(
                "/otp/request",
                headers=self.headers,
                json={"fullName": "Retry User", "email": "retry@example.com"},
            ).status_code,
            200,
        )
        otp = extract_otp_from_body(FakeSmtpServer.sent_messages[-1]["body"])

        self.db.fail_finalize = True
        db_err = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "retry@example.com", "code": otp},
        )
        self.assertEqual(db_err.status_code, 503)
        self.assertEqual(db_err.json()["error"]["code"], "DATABASE_ERROR")
        # OTP challenge preserved in Redis for retry!
        self.assertIn("flyig:otp:retry@example.com", self.redis.keys_snapshot())

        # 3. DB recovers, confirmation SMTP fails -> registration STILL verified & returned!
        self.db.fail_finalize = False
        FakeSmtpServer.fail_next = True
        ok_verify = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "retry@example.com", "code": otp},
        )
        self.assertEqual(ok_verify.status_code, 200)
        member = ok_verify.json()["member"]
        self.assertEqual(member["emailDelivery"]["status"], "failed")
        self.assertRegex(member["accessCode"], r"^FLYIG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$")
        self.assertEqual(self.db.rows_by_email["retry@example.com"]["status"], "verified")
        self.assertEqual(
            self.db.rows_by_email["retry@example.com"]["email_delivery_status"],
            "failed",
        )

    def test_access_code_collision_recovery_deadline_recheck_and_sql_hardening(self) -> None:
        # 1. Pending user UPDATE path handles access_code_hash collision via retry
        self.db.seed_row(
            {
                "id": "pending-collision-1",
                "email_normalized": "pending.collide@example.com",
                "email_display": "pending.collide@example.com",
                "full_name": "Pending Collide",
                "status": "pending",
            }
        )
        self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Pending Collide", "email": "pending.collide@example.com"},
        )
        pending_otp = extract_otp_from_body(FakeSmtpServer.sent_messages[-1]["body"])
        self.db.collision_count = 1
        pending_res = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "pending.collide@example.com", "code": pending_otp},
        )
        self.assertEqual(pending_res.status_code, 200)
        self.assertEqual(pending_res.json()["registrationId"], "pending-collision-1")
        self.assertEqual(self.db.get_registration_status("pending.collide@example.com"), "verified")

        # 2. New user INSERT path: exhausted collisions preserve Redis OTP for safe retry
        self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Insert Collide", "email": "insert.collide@example.com"},
        )
        insert_otp = extract_otp_from_body(FakeSmtpServer.sent_messages[-1]["body"])
        self.db.collision_count = 5
        exhausted = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "insert.collide@example.com", "code": insert_otp},
        )
        self.assertEqual(exhausted.status_code, 503)
        self.assertIn("flyig:otp:insert.collide@example.com", self.redis.keys_snapshot())

        # Retry succeeds once collision clears
        self.db.collision_count = 1
        recovered = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "insert.collide@example.com", "code": insert_otp},
        )
        self.assertEqual(recovered.status_code, 200)

        # 3. Post-lock database clock deadline check rejects even if API check passed
        self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Boundary User", "email": "boundary@example.com"},
        )
        boundary_otp = extract_otp_from_body(FakeSmtpServer.sent_messages[-1]["body"])

        def expire_after_lock(db_instance: FakeSupabaseDatabase) -> None:
            db_instance.deadline_passed = True

        self.db.post_lock_hook = expire_after_lock
        late_lock = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "boundary@example.com", "code": boundary_otp},
        )
        self.assertEqual(late_lock.status_code, 410)
        self.assertEqual(late_lock.json()["error"]["code"], "DEADLINE_PASSED")
        self.assertNotIn("flyig:otp:boundary@example.com", self.redis.keys_snapshot())
        self.db.post_lock_hook = None
        self.db.deadline_passed = False

        # 4. Null/invalid deadlines are rejected by database client
        with self.assertRaises(ValueError):
            backend.SupabaseFoundingDatabase.finalize_verified_registration(  # type: ignore[arg-type]
                self.db,
                email_normalized="x@example.com",
                email_display="x@example.com",
                full_name="X",
                access_code_hash="a" * 64,
                access_code_last4="ABCD",
                benefit_terms_version=backend.BENEFIT_TERMS_VERSION,
                deadline_iso="",
            )
        with self.assertRaises(ValueError):
            backend.SupabaseFoundingDatabase.finalize_verified_registration(  # type: ignore[arg-type]
                self.db,
                email_normalized="x@example.com",
                email_display="x@example.com",
                full_name="X",
                access_code_hash="a" * 64,
                access_code_last4="ABCD",
                benefit_terms_version=backend.BENEFIT_TERMS_VERSION,
                deadline_iso="not-a-timestamp",
            )

        # 5. Verify hardened SQL migration invariants
        sql_path = (
            Path(__file__).resolve().parent.parent
            / "supabase"
            / "migrations"
            / "0002_finalize_founding_verification.sql"
        )
        sql_text = sql_path.read_text(encoding="utf-8")
        self.assertIn("set search_path = pg_catalog, pg_temp", sql_text)
        self.assertIn("p_deadline is null or not pg_catalog.isfinite(p_deadline)", sql_text)
        self.assertGreaterEqual(sql_text.count("pg_catalog.clock_timestamp()"), 3)
        self.assertEqual(sql_text.count("ACCESS_CODE_COLLISION"), 3)
        self.assertIn("grant execute on function public.finalize_founding_verification", sql_text)
        self.assertIn("to service_role;", sql_text)


if __name__ == "__main__":
    unittest.main()
