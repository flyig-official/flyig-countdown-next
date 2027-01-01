import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  RequestOtpSchema,
  type RequestOtpSuccessResponse,
} from "@/lib/founding/contracts";
import {
  generateOtpCode,
  hashOtp,
  hashRateLimitKey,
} from "@/lib/server/crypto";
import { getCloudflareRuntimeEnv } from "@/lib/server/d1";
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
import { getFoundingStore } from "@/lib/server/storage";
import { verifyTurnstileIfConfigured } from "@/lib/server/turnstile";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const runtimeEnv = await getCloudflareRuntimeEnv();

  if (!verifySameOrigin(request, runtimeEnv)) {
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

  const { fullName, email, occupation, phone, turnstileToken } = parsed.data;

  try {
    // Fail closed immediately if secrets, email delivery, or storage are unconfigured.
    // Never simulate OTP delivery or store unsendable pending challenges.
    const secrets = getCryptoSecrets(runtimeEnv);
    getEmailProviderConfig(runtimeEnv);
    const store = await getFoundingStore(runtimeEnv);
    const clientIp = getClientIp(request);

    // Optional Cloudflare Turnstile verification (active when TURNSTILE_SECRET_KEY is configured)
    const turnstile = await verifyTurnstileIfConfigured({
      token: turnstileToken,
      remoteIp: clientIp,
      runtimeEnv,
    });
    if (!turnstile.verified) {
      return apiError(403, "TURNSTILE_FAILED", turnstile.message);
    }

    // DB-backed sliding-window rate limits (per IP and per email)
    const ipLimit = await store.checkAndRecordRateLimit({
      scope: "otp_request_ip",
      keyHash: hashRateLimitKey("otp_request_ip", clientIp, secrets.rateLimitHashSecret),
      limit: 12,
      windowSeconds: 900,
    });
    if (!ipLimit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many verification requests. Please try again in ${ipLimit.retryAfterSeconds}s.`,
        { retryAfterSeconds: ipLimit.retryAfterSeconds }
      );
    }

    const emailLimit = await store.checkAndRecordRateLimit({
      scope: "otp_request_email",
      keyHash: hashRateLimitKey("otp_request_email", email, secrets.rateLimitHashSecret),
      limit: 5,
      windowSeconds: 900,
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
    const existing = await store.findRegistrationByEmail(email);
    if (existing && (existing.status === "verified" || existing.status === "redeemed")) {
      return apiError(
        409,
        "ALREADY_REGISTERED",
        "This email has already claimed Founding Access."
      );
    }

    // Enforce server-side 60s resend cooldown before issuing a new challenge
    const lastCreatedMs = await store.getLatestChallengeCreatedAtMs(email);
    if (lastCreatedMs !== null) {
      const elapsedSeconds = Math.floor((Date.now() - lastCreatedMs) / 1000);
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

    // Issue fresh CSPRNG 6-digit OTP (only HMAC hash stored in DB)
    const nowMs = Date.now();
    const otpCode = generateOtpCode();
    const otpHash = hashOtp(email, otpCode, secrets.otpHashSecret);
    const ipHash = hashOtp("ip", clientIp, secrets.rateLimitHashSecret);
    const expiresAtMs = nowMs + OTP_TTL_SECONDS * 1000;

    const { challengeId } = await store.upsertPendingRegistrationAndCreateOtp({
      existingRegistrationId: existing ? existing.id : null,
      emailNormalized: email,
      emailDisplay: email,
      fullName,
      occupation: occupation ?? null,
      phone: phone ?? null,
      otpHash,
      expiresAtMs,
      maxAttempts: OTP_MAX_ATTEMPTS,
      requestedIpHash: ipHash,
      nowMs,
    });

    // Real email delivery — never simulated
    try {
      await sendOtpEmail(
        {
          to: email,
          fullName,
          otpCode,
          expiresMinutes: Math.floor(OTP_TTL_SECONDS / 60),
        },
        runtimeEnv
      );
    } catch (emailErr) {
      console.error(
        "[founding/request-otp] email delivery failed:",
        emailErr instanceof Error ? emailErr.message : "unknown error"
      );
      // Consume undelivered OTP immediately so no orphaned valid challenge remains
      await store.consumeOtpChallenge(challengeId);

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
