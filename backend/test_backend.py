"""Unit & integration tests for Flyig Python + Redis + Gmail SMTP verification."""

from __future__ import annotations

import json
import sys
import time
import unittest
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app as backend  # noqa: E402


class FakeRedis:
    """In-memory Redis double supporting TTL expiry and NX semantics."""

    def __init__(self) -> None:
        self.store: dict[str, tuple[Any, float | None]] = {}

    def _purge_if_expired(self, name: str) -> None:
        entry = self.store.get(name)
        if entry is None:
            return
        _, expires_at = entry
        if expires_at is not None and time.time() >= expires_at:
            del self.store[name]

    def ping(self) -> bool:
        return True

    def get(self, name: str) -> Any:
        self._purge_if_expired(name)
        entry = self.store.get(name)
        return None if entry is None else entry[0]

    def set(
        self,
        name: str,
        value: str,
        ex: int | None = None,
        nx: bool = False,
    ) -> bool:
        self._purge_if_expired(name)
        if nx and name in self.store:
            return False
        expires_at = None if ex is None else time.time() + ex
        self.store[name] = (value, expires_at)
        return True

    def delete(self, *names: str) -> int:
        deleted = 0
        for name in names:
            if name in self.store:
                del self.store[name]
                deleted += 1
        return deleted

    def ttl(self, name: str) -> int:
        self._purge_if_expired(name)
        entry = self.store.get(name)
        if entry is None:
            return -2
        _, expires_at = entry
        if expires_at is None:
            return -1
        return max(1, int(expires_at - time.time()))

    def incr(self, name: str) -> int:
        self._purge_if_expired(name)
        entry = self.store.get(name)
        current = 0 if entry is None else int(entry[0])
        expires_at = None if entry is None else entry[1]
        current += 1
        self.store[name] = (current, expires_at)
        return current

    def expire(self, name: str, seconds: int) -> bool:
        self._purge_if_expired(name)
        entry = self.store.get(name)
        if entry is None:
            return False
        self.store[name] = (entry[0], time.time() + seconds)
        return True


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


class FlyigPythonBackendTests(unittest.TestCase):
    def setUp(self) -> None:
        FakeSmtpServer.sent_messages = []
        FakeSmtpServer.fail_next = False
        FakeSmtpServer.logged_in_creds = None
        self.redis = FakeRedis()
        self.settings = backend.Settings(
            redis_url="redis://localhost:6379/0",
            email_app_name="Flyig",
            gmail_user="flyig.test@gmail.com",
            gmail_app_password="abcd efgh ijkl mnop",
            otp_secret="test-otp-secret",
            python_api_key="internal-secret",
            allowed_origins=("http://localhost:3000",),
        )
        self.app = backend.create_app(
            settings=self.settings,
            redis_client=self.redis,
            smtp_factory=FakeSmtpServer,  # type: ignore[arg-type]
            clock_ms_fn=lambda: backend.TARGET_TIMESTAMP_MS - 3_600_000,
        )
        self.client = TestClient(self.app)
        self.headers = {"X-API-Key": "internal-secret"}

    def test_health_and_auth_guard(self) -> None:
        health = self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertTrue(health.json()["ok"])
        self.assertEqual(health.json()["emailAppName"], "Flyig")

        unauth = self.client.post(
            "/otp/request",
            json={"fullName": "Aarav Patel", "email": "aarav@example.com"},
        )
        self.assertEqual(unauth.status_code, 401)

    def test_full_otp_request_and_verify_flow(self) -> None:
        req = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Aarav Patel", "email": "Aarav@Example.com"},
        )
        self.assertEqual(req.status_code, 200)
        self.assertEqual(req.json()["email"], "aarav@example.com")
        self.assertEqual(len(FakeSmtpServer.sent_messages), 1)
        sent = FakeSmtpServer.sent_messages[0]
        self.assertEqual(sent["host"], "smtp.gmail.com")
        self.assertEqual(sent["port"], 465)
        self.assertTrue(sent["from"].startswith("Flyig "))
        # Strips spaces cleanly when passing App Password to Gmail SMTP
        self.assertEqual(
            FakeSmtpServer.logged_in_creds,
            ("flyig.test@gmail.com", "abcdefghijklmnop"),
        )

        # OTP stored hashed in Redis, not plaintext
        otp = extract_otp_from_body(sent["body"])
        raw_redis_otp = self.redis.get("flyig:otp:aarav@example.com")
        self.assertNotIn(otp, raw_redis_otp)

        # Resend cooldown blocks immediate retry
        cooldown = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Aarav Patel", "email": "aarav@example.com"},
        )
        self.assertEqual(cooldown.status_code, 429)
        self.assertEqual(cooldown.json()["error"]["code"], "RESEND_COOLDOWN")

        # Verify succeeds and creates verified Redis member + sends confirmation email
        ver = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "aarav@example.com", "code": otp},
        )
        self.assertEqual(ver.status_code, 200)
        member = ver.json()["member"]
        self.assertEqual(member["status"], "FOUNDING_MEMBER")
        self.assertRegex(
            member["accessCode"], r"^FLYIG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$"
        )
        self.assertEqual(member["emailDelivery"]["status"], "sent")
        self.assertEqual(len(FakeSmtpServer.sent_messages), 2)
        self.assertIsNone(self.redis.get("flyig:otp:aarav@example.com"))

        saved_member = json.loads(self.redis.get("flyig:member:aarav@example.com"))
        self.assertEqual(saved_member["accessCode"], member["accessCode"])
        self.assertEqual(
            self.redis.get(f"flyig:code:{member['accessCode']}"), "aarav@example.com"
        )

        # Duplicate registration rejected
        dup = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Aarav Patel", "email": "aarav@example.com"},
        )
        self.assertEqual(dup.status_code, 409)
        self.assertEqual(dup.json()["error"]["code"], "ALREADY_REGISTERED")

    def test_wrong_otp_lockout_and_smtp_failure_cleanup(self) -> None:
        # SMTP failure cleans up Redis OTP + cooldown and returns 502 without leaking secret
        FakeSmtpServer.fail_next = True
        fail_res = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Fail User", "email": "fail@example.com"},
        )
        self.assertEqual(fail_res.status_code, 502)
        self.assertEqual(fail_res.json()["error"]["code"], "EMAIL_DELIVERY_FAILED")
        self.assertIsNone(self.redis.get("flyig:otp:fail@example.com"))
        self.assertIsNone(self.redis.get("flyig:cooldown:fail@example.com"))

        # Retry succeeds once SMTP works, then 5 bad OTP attempts lock out
        FakeSmtpServer.fail_next = False
        ok_res = self.client.post(
            "/otp/request",
            headers=self.headers,
            json={"fullName": "Lock User", "email": "lock@example.com"},
        )
        self.assertEqual(ok_res.status_code, 200)

        for attempt in range(4):
            bad = self.client.post(
                "/otp/verify",
                headers=self.headers,
                json={"email": "lock@example.com", "code": "000000"},
            )
            self.assertEqual(bad.status_code, 401)
            self.assertEqual(bad.json()["error"]["code"], "OTP_INVALID")

        locked = self.client.post(
            "/otp/verify",
            headers=self.headers,
            json={"email": "lock@example.com", "code": "000000"},
        )
        self.assertEqual(locked.status_code, 429)
        self.assertEqual(locked.json()["error"]["code"], "OTP_LOCKED")
        self.assertIsNone(self.redis.get("flyig:otp:lock@example.com"))


if __name__ == "__main__":
    unittest.main()
