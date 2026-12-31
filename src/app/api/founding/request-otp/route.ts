import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  RequestOtpSchema,
  type RequestOtpSuccessResponse,
} from "@/lib/founding/contracts";
import { generateOtpCode, hashOtp } from "@/lib/server/crypto";
import { sendOtpEmail } from "@/lib/server/email";
import {
  ConfigurationError,
  getCryptoSecrets,
  getEmailProviderConfig,
} from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { checkAndRecordRateLimit } from "@/lib/server/rate-limit";
import { getSupabaseAdminClient } from "@/lib/server/supabase";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) {
    return apiError(403, "FORBIDDEN_ORIGIN", "Cross-origin request rejected.");
  }

  // Server-side deadline enforcement (never trust client clock)
  if (Date.now() >= TARGET_TIMESTAMP_MS) {
    return apiError(
      410,
      "DEADLINE_PASSED",
      "The Founding Access window closed when the countdown reached zero."
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }

  const parsed = RequestOtpSchema.safeParse(rawBody);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      if (!fieldErrors[key]) {
        fieldErrors[key] = issue.message;
      }
    }
    return apiError(
      422,
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Please check your details.",
      fieldErrors
    );
  }

  const { fullName, email, occupation, phone } = parsed.data;

  try {
    // Fail closed immediately if backend/secrets/email delivery are unconfigured.
    // Never simulate OTP delivery or store unsendable pending challenges.
    const secrets = getCryptoSecrets();
    getEmailProviderConfig();
    const supabase = getSupabaseAdminClient();
    const clientIp = getClientIp(request);

    // DB-backed sliding-window rate limits (per IP and per email)
    const ipLimit = await checkAndRecordRateLimit(supabase, {
      scope: "otp_request_ip",
      key: clientIp,
      secret: secrets.rateLimitHashSecret,
      limit: 12,
      windowSeconds: 900, // 15 minutes
    });
    if (!ipLimit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many verification requests. Please try again in ${ipLimit.retryAfterSeconds}s.`,
        { retryAfterSeconds: ipLimit.retryAfterSeconds }
      );
    }

    const emailLimit = await checkAndRecordRateLimit(supabase, {
      scope: "otp_request_email",
      key: email,
      secret: secrets.rateLimitHashSecret,
      limit: 5,
      windowSeconds: 900, // 15 minutes
    });
    if (!emailLimit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many codes requested for this email. Please wait ${emailLimit.retryAfterSeconds}s.`,
        { retryAfterSeconds: emailLimit.retryAfterSeconds }
      );
    }

    // Duplicate registration prevention for already-verified emails
    const { data: existing, error: existingError } = await supabase
      .from("founding_registrations")
      .select("id, status")
      .eq("email_normalized", email)
      .maybeSingle();

    if (existingError) {
      console.error("[founding/request-otp] lookup error:", existingError.message);
      return apiError(
        500,
        "DATABASE_ERROR",
        "Unable to verify registration status right now."
      );
    }

    if (existing && (existing.status === "verified" || existing.status === "redeemed")) {
      return apiError(
        409,
        "ALREADY_REGISTERED",
        "This email has already claimed Founding Access."
      );
    }

    // Enforce server-side 60s resend cooldown before issuing a new challenge
    const { data: lastChallenge, error: lastChallengeError } = await supabase
      .from("otp_challenges")
      .select("created_at")
      .eq("email_normalized", email)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lastChallengeError) {
      console.error(
        "[founding/request-otp] cooldown check error:",
        lastChallengeError.message
      );
      return apiError(
        500,
        "DATABASE_ERROR",
        "Unable to check verification cooldown right now."
      );
    }

    if (lastChallenge?.created_at) {
      const elapsedSeconds = Math.floor(
        (Date.now() - new Date(lastChallenge.created_at).getTime()) / 1000
      );
      if (elapsedSeconds < OTP_RESEND_COOLDOWN_SECONDS) {
        const remaining = OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds;
        return apiError(
          429,
          "RESEND_COOLDOWN",
          `Please wait ${remaining}s before requesting another code.`,
          { retryAfterSeconds: remaining }
        );
      }
    }

    // Create or update pending registration safely
    let registrationId: string;
    if (existing) {
      const { error: updateError } = await supabase
        .from("founding_registrations")
        .update({
          full_name: fullName,
          email_display: email,
          occupation: occupation ?? null,
          phone: phone ?? null,
        })
        .eq("id", existing.id)
        .eq("status", "pending");

      if (updateError) {
        console.error("[founding/request-otp] update error:", updateError.message);
        return apiError(
          500,
          "DATABASE_ERROR",
          "Could not update your pending registration."
        );
      }
      registrationId = existing.id;
    } else {
      const { data: inserted, error: insertError } = await supabase
        .from("founding_registrations")
        .insert({
          email_normalized: email,
          email_display: email,
          full_name: fullName,
          occupation: occupation ?? null,
          phone: phone ?? null,
          status: "pending",
        })
        .select("id")
        .single();

      if (insertError || !inserted) {
        console.error("[founding/request-otp] insert error:", insertError?.message);
        return apiError(
          500,
          "DATABASE_ERROR",
          "Could not start your registration right now."
        );
      }
      registrationId = inserted.id;
    }

    // Invalidate any prior unconsumed OTP challenges for this registration
    await supabase
      .from("otp_challenges")
      .update({ consumed_at: new Date().toISOString() })
      .eq("registration_id", registrationId)
      .is("consumed_at", null);

    // Issue fresh CSPRNG 6-digit OTP (only HMAC hash stored in DB)
    const otpCode = generateOtpCode();
    const otpHash = hashOtp(email, otpCode, secrets.otpHashSecret);
    const ipHash = hashOtp("ip", clientIp, secrets.rateLimitHashSecret);
    const expiresAtIso = new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();

    const { data: challenge, error: challengeError } = await supabase
      .from("otp_challenges")
      .insert({
        registration_id: registrationId,
        email_normalized: email,
        code_hash: otpHash,
        expires_at: expiresAtIso,
        max_attempts: OTP_MAX_ATTEMPTS,
        requested_ip_hash: ipHash,
      })
      .select("id")
      .single();

    if (challengeError || !challenge) {
      console.error(
        "[founding/request-otp] challenge insert error:",
        challengeError?.message
      );
      return apiError(
        500,
        "DATABASE_ERROR",
        "Could not create verification challenge."
      );
    }

    // Real email delivery — never simulated
    try {
      await sendOtpEmail({
        to: email,
        fullName,
        otpCode,
        expiresMinutes: Math.floor(OTP_TTL_SECONDS / 60),
      });
    } catch (emailErr) {
      console.error(
        "[founding/request-otp] email delivery failed:",
        emailErr instanceof Error ? emailErr.message : "unknown error"
      );
      // Consume undelivered OTP immediately so no orphaned valid challenge remains
      await supabase
        .from("otp_challenges")
        .update({ consumed_at: new Date().toISOString() })
        .eq("id", challenge.id);

      return apiError(
        502,
        "EMAIL_DELIVERY_FAILED",
        "We could not deliver the verification email right now. Please try again shortly."
      );
    }

    return jsonNoStore<RequestOtpSuccessResponse>({
      ok: true,
      email,
      expiresInSeconds: OTP_TTL_SECONDS,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    });
  } catch (err) {
    if (err instanceof ConfigurationError) {
      return apiError(503, err.code, err.message);
    }
    console.error(
      "[founding/request-otp] unexpected error:",
      err instanceof Error ? err.message : "unknown error"
    );
    return apiError(
      500,
      "INTERNAL_ERROR",
      "An unexpected error occurred. Please try again."
    );
  }
}
