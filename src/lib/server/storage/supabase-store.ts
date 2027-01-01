import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ExistingRegistrationRecord,
  FoundingStore,
  RateLimitCheckResult,
  RedeemCodeResult,
  RegistrationStatus,
  VerifyOtpResult,
} from "@/lib/server/storage/types";

interface VerifyRpcRow {
  result_code: VerifyOtpResult["resultCode"];
  registration_id: string | null;
  full_name: string | null;
  email_display: string | null;
  attempts_remaining: number;
}

interface RedeemRpcRow {
  result_code: RedeemCodeResult["resultCode"];
  registration_id: string | null;
  redeemed_at: string | null;
}

/**
 * Preserved Supabase PostgreSQL storage adapter for zero-downtime rollback.
 */
export class SupabaseFoundingStore implements FoundingStore {
  constructor(private readonly supabase: SupabaseClient) {}

  async checkAndRecordRateLimit(params: {
    readonly scope: string;
    readonly keyHash: string;
    readonly limit: number;
    readonly windowSeconds: number;
    readonly nowMs?: number;
  }): Promise<RateLimitCheckResult> {
    const nowMs = params.nowMs ?? Date.now();
    const windowStartIso = new Date(
      nowMs - params.windowSeconds * 1000
    ).toISOString();

    const { data: recent, error: countError } = await this.supabase
      .from("rate_limit_events")
      .select("created_at")
      .eq("scope", params.scope)
      .eq("key_hash", params.keyHash)
      .gte("created_at", windowStartIso)
      .order("created_at", { ascending: true });

    if (countError) {
      throw new Error(`Rate limit lookup failed: ${countError.message}`);
    }

    const rows = recent ?? [];
    if (rows.length >= params.limit) {
      const oldest = rows[0]?.created_at;
      const oldestMs = oldest ? new Date(oldest).getTime() : nowMs;
      const retryMs = oldestMs + params.windowSeconds * 1000 - nowMs;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
      };
    }

    const { error: insertError } = await this.supabase
      .from("rate_limit_events")
      .insert({
        scope: params.scope,
        key_hash: params.keyHash,
      });

    if (insertError) {
      throw new Error(`Rate limit write failed: ${insertError.message}`);
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  async findRegistrationByEmail(
    emailNormalized: string
  ): Promise<ExistingRegistrationRecord | null> {
    const { data, error } = await this.supabase
      .from("founding_registrations")
      .select("id, status")
      .eq("email_normalized", emailNormalized)
      .maybeSingle();

    if (error) {
      throw new Error(`Registration lookup failed: ${error.message}`);
    }
    if (!data) return null;
    return {
      id: data.id as string,
      status: data.status as RegistrationStatus,
    };
  }

  async getLatestChallengeCreatedAtMs(
    emailNormalized: string
  ): Promise<number | null> {
    const { data, error } = await this.supabase
      .from("otp_challenges")
      .select("created_at")
      .eq("email_normalized", emailNormalized)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Cooldown check failed: ${error.message}`);
    }

    return data?.created_at ? new Date(data.created_at as string).getTime() : null;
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
  }): Promise<{ readonly registrationId: string; readonly challengeId: string }> {
    let registrationId: string;
    if (params.existingRegistrationId) {
      const { error: updateError } = await this.supabase
        .from("founding_registrations")
        .update({
          full_name: params.fullName,
          email_display: params.emailDisplay,
          occupation: params.occupation,
          phone: params.phone,
        })
        .eq("id", params.existingRegistrationId)
        .eq("status", "pending");

      if (updateError) {
        throw new Error(`Pending update failed: ${updateError.message}`);
      }
      registrationId = params.existingRegistrationId;
    } else {
      const { data: inserted, error: insertError } = await this.supabase
        .from("founding_registrations")
        .insert({
          email_normalized: params.emailNormalized,
          email_display: params.emailDisplay,
          full_name: params.fullName,
          occupation: params.occupation,
          phone: params.phone,
          status: "pending",
        })
        .select("id")
        .single();

      if (insertError || !inserted) {
        throw new Error(`Registration insert failed: ${insertError?.message}`);
      }
      registrationId = inserted.id as string;
    }

    await this.supabase
      .from("otp_challenges")
      .update({ consumed_at: new Date().toISOString() })
      .eq("registration_id", registrationId)
      .is("consumed_at", null);

    const { data: challenge, error: challengeError } = await this.supabase
      .from("otp_challenges")
      .insert({
        registration_id: registrationId,
        email_normalized: params.emailNormalized,
        code_hash: params.otpHash,
        expires_at: new Date(params.expiresAtMs).toISOString(),
        max_attempts: params.maxAttempts,
        requested_ip_hash: params.requestedIpHash,
      })
      .select("id")
      .single();

    if (challengeError || !challenge) {
      throw new Error(`Challenge insert failed: ${challengeError?.message}`);
    }

    return { registrationId, challengeId: challenge.id as string };
  }

  async consumeOtpChallenge(challengeId: string, nowMs?: number): Promise<void> {
    await this.supabase
      .from("otp_challenges")
      .update({ consumed_at: new Date(nowMs ?? Date.now()).toISOString() })
      .eq("id", challengeId);
  }

  async verifyFoundingOtp(params: {
    readonly emailNormalized: string;
    readonly otpHash: string;
    readonly accessCodeHash: string;
    readonly accessCodeLast4: string;
    readonly deadlineMs: number;
  }): Promise<VerifyOtpResult> {
    const { data: rpcRows, error: rpcError } = await this.supabase.rpc(
      "verify_founding_otp",
      {
        p_email_normalized: params.emailNormalized,
        p_otp_hash: params.otpHash,
        p_access_code_hash: params.accessCodeHash,
        p_access_code_last4: params.accessCodeLast4,
        p_deadline: new Date(params.deadlineMs).toISOString(),
      }
    );

    if (rpcError) {
      throw new Error(`Supabase verify RPC failed: ${rpcError.message}`);
    }

    const row = (Array.isArray(rpcRows) ? rpcRows[0] : rpcRows) as
      | VerifyRpcRow
      | undefined;

    if (!row) {
      throw new Error("Supabase verify RPC returned no result.");
    }

    if (row.result_code === "VERIFIED") {
      return {
        resultCode: "VERIFIED",
        registrationId: row.registration_id ?? "",
        fullName: row.full_name ?? "Founding Member",
        emailDisplay: row.email_display ?? params.emailNormalized,
        attemptsRemaining: 0,
      };
    }

    return {
      resultCode: row.result_code,
      registrationId: row.registration_id,
      fullName: row.full_name,
      emailDisplay: row.email_display,
      attemptsRemaining: row.attempts_remaining,
    };
  }

  async updateEmailDeliveryStatus(params: {
    readonly registrationId: string;
    readonly status: "sent" | "failed";
    readonly provider?: string;
    readonly error?: string | null;
    readonly sentAtIso?: string | null;
  }): Promise<void> {
    await this.supabase
      .from("founding_registrations")
      .update({
        email_delivery_status: params.status,
        ...(params.provider ? { email_delivery_provider: params.provider } : {}),
        email_delivery_error: params.error ?? null,
        ...(params.sentAtIso ? { email_sent_at: params.sentAtIso } : {}),
      })
      .eq("id", params.registrationId);
  }

  async redeemFoundingCode(params: {
    readonly accessCodeHash: string;
    readonly verifiedAccountId: string;
    readonly verifiedEmailNormalized: string;
    readonly metadata?: Record<string, unknown>;
  }): Promise<RedeemCodeResult> {
    const { data: rpcRows, error: rpcError } = await this.supabase.rpc(
      "redeem_founding_code",
      {
        p_access_code_hash: params.accessCodeHash,
        p_verified_account_id: params.verifiedAccountId,
        p_verified_email_normalized: params.verifiedEmailNormalized,
        p_metadata: params.metadata ?? {},
      }
    );

    if (rpcError) {
      throw new Error(`Supabase redeem RPC failed: ${rpcError.message}`);
    }

    const row = (Array.isArray(rpcRows) ? rpcRows[0] : rpcRows) as
      | RedeemRpcRow
      | undefined;

    if (!row) {
      throw new Error("Supabase redeem RPC returned no result.");
    }

    if (row.result_code === "REDEEMED") {
      return {
        resultCode: "REDEEMED",
        registrationId: row.registration_id ?? "",
        redeemedAt: row.redeemed_at ?? new Date().toISOString(),
      };
    }

    return {
      resultCode: row.result_code,
      registrationId: row.registration_id,
      redeemedAt: null,
    };
  }
}
