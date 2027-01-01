"""
Supabase PostgreSQL persistence layer for Flyig Founding Access registrations.

Reuses the existing `public.founding_registrations` schema (commit 2c40466):
  - Preserves existing rows, including pending registrations eligible to verify.
  - Never overwrites verified or redeemed registrations.
  - Stores only `access_code_hash` + `access_code_last4` (never plaintext codes).
  - Finalizes verification atomically via `finalize_founding_verification` RPC.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol

from supabase import Client, create_client

RegistrationStatus = Literal["pending", "verified", "redeemed"]
FinalizeResultCode = Literal[
    "DEADLINE_PASSED",
    "ALREADY_VERIFIED",
    "ACCESS_CODE_COLLISION",
    "VERIFIED",
]


@dataclass(frozen=True)
class FinalizeVerificationResult:
    result_code: FinalizeResultCode
    registration_id: str | None = None
    full_name: str | None = None
    email_display: str | None = None
    verified_at: str | None = None


class FoundingDatabase(Protocol):
    """Persistence contract for Founding registrations."""

    def ping(self) -> None: ...

    def get_registration_status(
        self, email_normalized: str
    ) -> RegistrationStatus | None: ...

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
    ) -> FinalizeVerificationResult: ...

    def update_email_delivery_status(
        self,
        *,
        registration_id: str,
        status: Literal["sent", "failed"],
        provider: str,
        error: str | None,
        sent_at_iso: str | None,
    ) -> None: ...


class SupabaseFoundingDatabase:
    """Supabase Admin (`service_role`) persistence client."""

    def __init__(self, client: Client) -> None:
        self._client = client

    @classmethod
    def from_credentials(
        cls, *, url: str, service_role_key: str
    ) -> "SupabaseFoundingDatabase":
        client = create_client(url, service_role_key)
        return cls(client)

    def ping(self) -> None:
        self._client.table("founding_registrations").select("id").limit(1).execute()

    def get_registration_status(
        self, email_normalized: str
    ) -> RegistrationStatus | None:
        response = (
            self._client.table("founding_registrations")
            .select("status")
            .eq("email_normalized", email_normalized)
            .limit(1)
            .execute()
        )
        rows = response.data or []
        if not rows:
            return None
        raw_status = str(rows[0].get("status", ""))
        if raw_status in ("pending", "verified", "redeemed"):
            return raw_status  # type: ignore[return-value]
        return None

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
        if not deadline_iso or not deadline_iso.strip():
            raise ValueError("Invalid verification deadline: empty value.")
        try:
            parsed_deadline = datetime.fromisoformat(deadline_iso.replace("Z", "+00:00"))
        except ValueError as exc:
            raise ValueError(f"Invalid verification deadline: {deadline_iso}") from exc
        if parsed_deadline.tzinfo is None:
            raise ValueError("Verification deadline must include timezone offset.")

        response = self._client.rpc(
            "finalize_founding_verification",
            {
                "p_email_normalized": email_normalized,
                "p_email_display": email_display,
                "p_full_name": full_name,
                "p_access_code_hash": access_code_hash,
                "p_access_code_last4": access_code_last4,
                "p_benefit_terms_version": benefit_terms_version,
                "p_deadline": deadline_iso,
            },
        ).execute()

        data = response.data
        row = data[0] if isinstance(data, list) and data else data
        if not isinstance(row, dict):
            raise RuntimeError("Supabase finalize_founding_verification returned no row.")

        return FinalizeVerificationResult(
            result_code=row["result_code"],
            registration_id=row.get("registration_id"),
            full_name=row.get("full_name"),
            email_display=row.get("email_display"),
            verified_at=row.get("verified_at"),
        )

    def update_email_delivery_status(
        self,
        *,
        registration_id: str,
        status: Literal["sent", "failed"],
        provider: str,
        error: str | None,
        sent_at_iso: str | None,
    ) -> None:
        payload: dict[str, object] = {
            "email_delivery_status": status,
            "email_delivery_provider": provider,
            "email_delivery_error": error,
        }
        if sent_at_iso is not None:
            payload["email_sent_at"] = sent_at_iso

        (
            self._client.table("founding_registrations")
            .update(payload)
            .eq("id", registration_id)
            .execute()
        )
