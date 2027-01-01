import { constantTimeEqualHex } from "@/lib/server/crypto";
import type {
  ExistingRegistrationRecord,
  FoundingStore,
  RateLimitCheckResult,
  RedeemCodeResult,
  RegistrationStatus,
  VerifyOtpResult,
} from "@/lib/server/storage/types";

interface RateLimitRow {
  created_at_ms: number;
}

interface RegistrationLookupRow {
  id: string;
  status: RegistrationStatus;
  full_name: string;
  email_display: string;
}

interface OtpChallengeRow {
  id: string;
  code_hash: string;
  expires_at_ms: number;
  attempts: number;
  max_attempts: number;
}

interface AttemptUpdateRow {
  attempts: number;
  max_attempts: number;
}

interface VerifiedRegistrationRow {
  id: string;
  full_name: string;
  email_display: string;
}

interface RedeemLookupRow {
  id: string;
  email_normalized: string;
  status: RegistrationStatus;
  deadline_eligible: number;
}

export class D1FoundingStore implements FoundingStore {
  constructor(private readonly db: D1Database) {}

  async checkAndRecordRateLimit(params: {
    readonly scope: string;
    readonly keyHash: string;
    readonly limit: number;
    readonly windowSeconds: number;
    readonly nowMs?: number;
  }): Promise<RateLimitCheckResult> {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const windowStartMs = nowMs - params.windowSeconds * 1000;

    const { results } = await this.db
      .prepare(
        `SELECT created_at_ms
           FROM rate_limit_events
          WHERE scope = ? AND key_hash = ? AND created_at_ms >= ?
          ORDER BY created_at_ms ASC`
      )
      .bind(params.scope, params.keyHash, windowStartMs)
      .all<RateLimitRow>();

    if (results.length >= params.limit) {
      const oldestMs = results[0]?.created_at_ms ?? nowMs;
      const retryMs = oldestMs + params.windowSeconds * 1000 - nowMs;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
      };
    }

    await this.db
      .prepare(
        `INSERT INTO rate_limit_events (scope, key_hash, created_at, created_at_ms)
         VALUES (?, ?, ?, ?)`
      )
      .bind(params.scope, params.keyHash, nowIso, nowMs)
      .run();

    return { allowed: true, retryAfterSeconds: 0 };
  }

  async findRegistrationByEmail(
    emailNormalized: string
  ): Promise<ExistingRegistrationRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, status
           FROM founding_registrations
          WHERE email_normalized = ?
          LIMIT 1`
      )
      .bind(emailNormalized)
      .first<Pick<RegistrationLookupRow, "id" | "status">>();

    if (!row) return null;
    return { id: row.id, status: row.status };
  }

  async getLatestChallengeCreatedAtMs(
    emailNormalized: string
  ): Promise<number | null> {
    const row = await this.db
      .prepare(
        `SELECT created_at_ms
           FROM otp_challenges
          WHERE email_normalized = ?
          ORDER BY created_at_ms DESC, rowid DESC
          LIMIT 1`
      )
      .bind(emailNormalized)
      .first<{ created_at_ms: number }>();

    return row?.created_at_ms ?? null;
  }

  async upsertPendingRegistrationAndCreateOtp(params: {
    readonly existingRegistrationId: string | null;
    readonly emailNormalized: string;
    readonly emailDisplay: string;
    readonly fullName: string;
    readonly occupation: string | null;
    readonly phone: string | null;
    readonly otpHash: string;
    readonly expiresAtMs: number;
    readonly maxAttempts: number;
    readonly requestedIpHash: string;
    readonly nowMs?: number;
  }): Promise<{ readonly registrationId: string; readonly challengeId: string }> {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(params.expiresAtMs).toISOString();
    const registrationId = params.existingRegistrationId ?? crypto.randomUUID();
    const challengeId = crypto.randomUUID();

    if (params.existingRegistrationId) {
      const batchResults = await this.db.batch([
        this.db
          .prepare(
            `UPDATE founding_registrations
                SET full_name = ?,
                    email_display = ?,
                    occupation = ?,
                    phone = ?,
                    updated_at = ?
              WHERE id = ? AND status = 'pending'`
          )
          .bind(
            params.fullName,
            params.emailDisplay,
            params.occupation,
            params.phone,
            nowIso,
            registrationId
          ),
        this.db
          .prepare(
            `UPDATE otp_challenges
                SET consumed_at = ?
              WHERE registration_id = ? AND consumed_at IS NULL`
          )
          .bind(nowIso, registrationId),
        this.db
          .prepare(
            `INSERT INTO otp_challenges (
               id, registration_id, email_normalized, code_hash,
               expires_at, expires_at_ms, attempts, max_attempts,
               consumed_at, requested_ip_hash, created_at, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?)`
          )
          .bind(
            challengeId,
            registrationId,
            params.emailNormalized,
            params.otpHash,
            expiresAtIso,
            params.expiresAtMs,
            params.maxAttempts,
            params.requestedIpHash,
            nowIso,
            nowMs
          ),
      ]);

      if ((batchResults[0]?.meta?.changes ?? 0) === 0) {
        throw new Error("Pending registration update failed (already verified or missing).");
      }
    } else {
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO founding_registrations (
               id, email_normalized, email_display, full_name,
               occupation, phone, status, deadline_eligible,
               benefit_terms_version, email_delivery_status,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 'v1-founding-fair-use', 'not_sent', ?, ?)`
          )
          .bind(
            registrationId,
            params.emailNormalized,
            params.emailDisplay,
            params.fullName,
            params.occupation,
            params.phone,
            nowIso,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT INTO otp_challenges (
               id, registration_id, email_normalized, code_hash,
               expires_at, expires_at_ms, attempts, max_attempts,
               consumed_at, requested_ip_hash, created_at, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?)`
          )
          .bind(
            challengeId,
            registrationId,
            params.emailNormalized,
            params.otpHash,
            expiresAtIso,
            params.expiresAtMs,
            params.maxAttempts,
            params.requestedIpHash,
            nowIso,
            nowMs
          ),
      ]);
    }

    return { registrationId, challengeId };
  }

  async consumeOtpChallenge(challengeId: string, nowMs?: number): Promise<void> {
    const nowIso = new Date(nowMs ?? Date.now()).toISOString();
    await this.db
      .prepare(
        `UPDATE otp_challenges
            SET consumed_at = ?
          WHERE id = ? AND consumed_at IS NULL`
      )
      .bind(nowIso, challengeId)
      .run();
  }

  async verifyFoundingOtp(params: {
    readonly emailNormalized: string;
    readonly otpHash: string;
    readonly accessCodeHash: string;
    readonly accessCodeLast4: string;
    readonly deadlineMs: number;
    readonly nowMs?: number;
  }): Promise<VerifyOtpResult> {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (nowMs >= params.deadlineMs) {
      return {
        resultCode: "DEADLINE_PASSED",
        registrationId: null,
        fullName: null,
        emailDisplay: null,
        attemptsRemaining: 0,
      };
    }

    const reg = await this.db
      .prepare(
        `SELECT id, status, full_name, email_display
           FROM founding_registrations
          WHERE email_normalized = ?
          LIMIT 1`
      )
      .bind(params.emailNormalized)
      .first<RegistrationLookupRow>();

    if (!reg) {
      return {
        resultCode: "NOT_FOUND",
        registrationId: null,
        fullName: null,
        emailDisplay: null,
        attemptsRemaining: 0,
      };
    }

    if (reg.status === "verified" || reg.status === "redeemed") {
      return {
        resultCode: "ALREADY_VERIFIED",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    const challenge = await this.db
      .prepare(
        `SELECT id, code_hash, expires_at_ms, attempts, max_attempts
           FROM otp_challenges
          WHERE registration_id = ?
            AND consumed_at IS NULL
          ORDER BY created_at_ms DESC, rowid DESC
          LIMIT 1`
      )
      .bind(reg.id)
      .first<OtpChallengeRow>();

    if (!challenge) {
      return {
        resultCode: "OTP_MISSING",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    if (challenge.expires_at_ms <= nowMs) {
      await this.consumeOtpChallenge(challenge.id, nowMs);
      return {
        resultCode: "OTP_EXPIRED",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    if (challenge.attempts >= challenge.max_attempts) {
      await this.consumeOtpChallenge(challenge.id, nowMs);
      return {
        resultCode: "OTP_LOCKED",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    // Constant-time digest comparison before atomic SQL state transition
    if (!constantTimeEqualHex(challenge.code_hash, params.otpHash)) {
      const updated = await this.db
        .prepare(
          `UPDATE otp_challenges
              SET attempts = attempts + 1,
                  consumed_at = CASE
                    WHEN attempts + 1 >= max_attempts THEN ?
                    ELSE NULL
                  END
            WHERE id = ?
              AND consumed_at IS NULL
              AND attempts < max_attempts
           RETURNING attempts, max_attempts`
        )
        .bind(nowIso, challenge.id)
        .first<AttemptUpdateRow>();

      if (!updated) {
        return {
          resultCode: "OTP_LOCKED",
          registrationId: reg.id,
          fullName: reg.full_name,
          emailDisplay: reg.email_display,
          attemptsRemaining: 0,
        };
      }

      const remaining = Math.max(0, updated.max_attempts - updated.attempts);
      return {
        resultCode: remaining === 0 ? "OTP_LOCKED" : "OTP_INVALID",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: remaining,
      };
    }

    // Atomic single-winner claim of the OTP challenge (prevents concurrent replay)
    const claimed = await this.db
      .prepare(
        `UPDATE otp_challenges
            SET consumed_at = ?
          WHERE id = ?
            AND consumed_at IS NULL
            AND code_hash = ?
            AND expires_at_ms > ?
            AND attempts < max_attempts
         RETURNING id`
      )
      .bind(nowIso, challenge.id, params.otpHash, nowMs)
      .first<{ id: string }>();

    if (!claimed) {
      // Another concurrent request consumed or expired the challenge first
      const latestReg = await this.findRegistrationByEmail(params.emailNormalized);
      if (
        latestReg &&
        (latestReg.status === "verified" || latestReg.status === "redeemed")
      ) {
        return {
          resultCode: "ALREADY_VERIFIED",
          registrationId: reg.id,
          fullName: reg.full_name,
          emailDisplay: reg.email_display,
          attemptsRemaining: 0,
        };
      }
      return {
        resultCode: "OTP_MISSING",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    // Atomically mark registration verified + issue unique single-use code hash
    const batchResults = await this.db.batch([
      this.db
        .prepare(
          `UPDATE founding_registrations
              SET status = 'verified',
                  verified_at = ?,
                  deadline_eligible = 1,
                  access_code_hash = ?,
                  access_code_last4 = ?,
                  access_code_issued_at = ?,
                  updated_at = ?
            WHERE id = ?
              AND status = 'pending'
              AND ? < ?
           RETURNING id, full_name, email_display`
        )
        .bind(
          nowIso,
          params.accessCodeHash,
          params.accessCodeLast4,
          nowIso,
          nowIso,
          reg.id,
          nowMs,
          params.deadlineMs
        ),
      this.db
        .prepare(
          `UPDATE otp_challenges
              SET consumed_at = ?
            WHERE registration_id = ?
              AND consumed_at IS NULL`
        )
        .bind(nowIso, reg.id),
    ]);

    const verifiedRow = batchResults[0]?.results?.[0] as
      | VerifiedRegistrationRow
      | undefined;

    if (!verifiedRow) {
      if (nowMs >= params.deadlineMs) {
        return {
          resultCode: "DEADLINE_PASSED",
          registrationId: null,
          fullName: null,
          emailDisplay: null,
          attemptsRemaining: 0,
        };
      }
      return {
        resultCode: "ALREADY_VERIFIED",
        registrationId: reg.id,
        fullName: reg.full_name,
        emailDisplay: reg.email_display,
        attemptsRemaining: 0,
      };
    }

    return {
      resultCode: "VERIFIED",
      registrationId: verifiedRow.id,
      fullName: verifiedRow.full_name,
      emailDisplay: verifiedRow.email_display,
      attemptsRemaining: 0,
    };
  }

  async updateEmailDeliveryStatus(params: {
    readonly registrationId: string;
    readonly status: "sent" | "failed";
    readonly provider?: string;
    readonly error?: string | null;
    readonly sentAtIso?: string | null;
  }): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE founding_registrations
            SET email_delivery_status = ?,
                email_delivery_provider = COALESCE(?, email_delivery_provider),
                email_delivery_error = ?,
                email_sent_at = COALESCE(?, email_sent_at),
                updated_at = ?
          WHERE id = ?`
      )
      .bind(
        params.status,
        params.provider ?? null,
        params.error ?? null,
        params.sentAtIso ?? null,
        nowIso,
        params.registrationId
      )
      .run();
  }

  async redeemFoundingCode(params: {
    readonly accessCodeHash: string;
    readonly verifiedAccountId: string;
    readonly verifiedEmailNormalized: string;
    readonly metadata?: Record<string, unknown>;
    readonly nowMs?: number;
  }): Promise<RedeemCodeResult> {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const metadataJson = JSON.stringify(params.metadata ?? {});

    const reg = await this.db
      .prepare(
        `SELECT id, email_normalized, status, deadline_eligible
           FROM founding_registrations
          WHERE access_code_hash = ?
          LIMIT 1`
      )
      .bind(params.accessCodeHash)
      .first<RedeemLookupRow>();

    if (!reg) {
      return {
        resultCode: "CODE_NOT_FOUND",
        registrationId: null,
        redeemedAt: null,
      };
    }

    if (reg.email_normalized !== params.verifiedEmailNormalized) {
      return {
        resultCode: "ACCOUNT_MISMATCH",
        registrationId: null,
        redeemedAt: null,
      };
    }

    if (reg.deadline_eligible !== 1) {
      return {
        resultCode: "NOT_ELIGIBLE",
        registrationId: reg.id,
        redeemedAt: null,
      };
    }

    if (reg.status === "redeemed") {
      return {
        resultCode: "ALREADY_REDEEMED",
        registrationId: reg.id,
        redeemedAt: null,
      };
    }

    if (reg.status !== "verified") {
      return {
        resultCode: "NOT_VERIFIED",
        registrationId: reg.id,
        redeemedAt: null,
      };
    }

    const redemptionId = crypto.randomUUID();

    // Atomic single-use redemption: both statements execute inside one SQLite batch transaction.
    // Conditional INSERT + UNIQUE(registration_id) guarantee zero double redemption under concurrency.
    const batchResults = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO founding_redemptions (
             id, registration_id, verified_account_id,
             verified_email_normalized, redeemed_at, metadata
           )
           SELECT ?, id, ?, ?, ?, ?
             FROM founding_registrations
            WHERE id = ?
              AND status = 'verified'
              AND deadline_eligible = 1
              AND email_normalized = ?`
        )
        .bind(
          redemptionId,
          params.verifiedAccountId,
          params.verifiedEmailNormalized,
          nowIso,
          metadataJson,
          reg.id,
          params.verifiedEmailNormalized
        ),
      this.db
        .prepare(
          `UPDATE founding_registrations
              SET status = 'redeemed',
                  updated_at = ?
            WHERE id = ?
              AND status = 'verified'
              AND EXISTS (
                SELECT 1
                  FROM founding_redemptions
                 WHERE registration_id = ?
                   AND id = ?
              )`
        )
        .bind(nowIso, reg.id, reg.id, redemptionId),
    ]);

    const insertedChanges = batchResults[0]?.meta?.changes ?? 0;
    const updatedChanges = batchResults[1]?.meta?.changes ?? 0;

    if (insertedChanges !== 1 || updatedChanges !== 1) {
      return {
        resultCode: "ALREADY_REDEEMED",
        registrationId: reg.id,
        redeemedAt: null,
      };
    }

    return {
      resultCode: "REDEEMED",
      registrationId: reg.id,
      redeemedAt: nowIso,
    };
  }
}
