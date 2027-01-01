import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import {
  BENEFIT_TERMS_SHORT,
  BENEFIT_TERMS_VERSION,
  VerifyOtpSchema,
  type VerifyOtpSuccessResponse,
} from "@/lib/founding/contracts";
import {
  RESERVATION_COOKIE_NAME,
  generateFoundingAccessCode,
  hashAccessCode,
  hashOtp,
  hashRateLimitKey,
  signReservationCookie,
} from "@/lib/server/crypto";
import { getCloudflareRuntimeEnv } from "@/lib/server/d1";
import { sendFoundingConfirmationEmail } from "@/lib/server/email";
import { ConfigurationError, getCryptoSecrets } from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { getFoundingStore } from "@/lib/server/storage";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const runtimeEnv = await getCloudflareRuntimeEnv();

  if (!verifySameOrigin(request, runtimeEnv)) {
    return apiError(403, "FORBIDDEN_ORIGIN", "Cross-origin request rejected.");
  }

  // Server-side deadline check before touching DB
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

  const parsed = VerifyOtpSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(
      422,
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Please enter the 6-digit code."
    );
  }

  const { email, code } = parsed.data;

  try {
    const secrets = getCryptoSecrets(runtimeEnv);
    const store = await getFoundingStore(runtimeEnv);
    const clientIp = getClientIp(request);

    // Rate limit verification attempts per IP & email
    const ipLimit = await store.checkAndRecordRateLimit({
      scope: "otp_verify_ip",
      keyHash: hashRateLimitKey("otp_verify_ip", clientIp, secrets.rateLimitHashSecret),
      limit: 20,
      windowSeconds: 900,
    });
    if (!ipLimit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many verification attempts. Please wait ${ipLimit.retryAfterSeconds}s.`,
        { retryAfterSeconds: ipLimit.retryAfterSeconds }
      );
    }

    const emailLimit = await store.checkAndRecordRateLimit({
      scope: "otp_verify_email",
      keyHash: hashRateLimitKey("otp_verify_email", email, secrets.rateLimitHashSecret),
      limit: 10,
      windowSeconds: 900,
    });
    if (!emailLimit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many verification attempts for this email. Please wait ${emailLimit.retryAfterSeconds}s.`,
        { retryAfterSeconds: emailLimit.retryAfterSeconds }
      );
    }

    const otpHash = hashOtp(email, code, secrets.otpHashSecret);
    const accessCode = generateFoundingAccessCode();
    const accessCodeHash = hashAccessCode(accessCode, secrets.accessCodeHashSecret);
    const accessCodeLast4 = accessCode.slice(-4);

    const result = await store.verifyFoundingOtp({
      emailNormalized: email,
      otpHash,
      accessCodeHash,
      accessCodeLast4,
      deadlineMs: TARGET_TIMESTAMP_MS,
    });

    switch (result.resultCode) {
      case "DEADLINE_PASSED":
        return apiError(
          410,
          "DEADLINE_PASSED",
          "The Founding Access window closed before verification completed."
        );
      case "NOT_FOUND":
      case "OTP_MISSING":
        return apiError(
          404,
          "OTP_NOT_FOUND",
          "No active verification code was found. Please request a new code."
        );
      case "ALREADY_VERIFIED":
        return apiError(
          409,
          "ALREADY_REGISTERED",
          "This email has already claimed Founding Access."
        );
      case "OTP_EXPIRED":
        return apiError(
          410,
          "OTP_EXPIRED",
          "This verification code has expired. Please request a new one."
        );
      case "OTP_LOCKED":
        return apiError(
          429,
          "OTP_LOCKED",
          "Too many incorrect attempts. Please request a new verification code."
        );
      case "OTP_INVALID":
        return apiError(
          401,
          "OTP_INVALID",
          result.attemptsRemaining > 0
            ? `Incorrect code. ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? "" : "s"} remaining.`
            : "Incorrect code. Please request a new verification code.",
          { attemptsRemaining: result.attemptsRemaining }
        );
      case "VERIFIED":
        break;
    }

    const { registrationId, fullName, emailDisplay: verifiedEmail } = result;

    // Attempt real personalized confirmation email delivery & persist honest status
    let emailDelivery: { status: "sent" | "failed"; error?: string };
    try {
      const sendResult = await sendFoundingConfirmationEmail(
        {
          to: verifiedEmail,
          fullName,
          accessCode,
        },
        runtimeEnv
      );

      await store.updateEmailDeliveryStatus({
        registrationId,
        status: "sent",
        provider: sendResult.provider,
        error: null,
        sentAtIso: new Date().toISOString(),
      });

      emailDelivery = { status: "sent" };
    } catch (emailErr) {
      const safeReason =
        emailErr instanceof Error
          ? emailErr.message.slice(0, 200)
          : "Email delivery failed";
      console.error("[founding/verify-otp] confirmation email failed:", safeReason);

      await store.updateEmailDeliveryStatus({
        registrationId,
        status: "failed",
        error: safeReason,
      });

      emailDelivery = {
        status: "failed",
        error:
          "Your access is reserved, but we couldn’t deliver the confirmation email. Please copy and save your code now.",
      };
    }

    const response = jsonNoStore<VerifyOtpSuccessResponse>({
      ok: true,
      member: {
        fullName,
        email: verifiedEmail,
        status: "FOUNDING_MEMBER",
        accessCode,
        benefitTermsVersion: BENEFIT_TERMS_VERSION,
        benefitsSummary: BENEFIT_TERMS_SHORT,
        verifiedAt: new Date().toISOString(),
        emailDelivery,
      },
    });

    // Signed HttpOnly cookie stores only registration ID for subtle "Access Reserved" UI state
    const cookieValue = signReservationCookie(
      registrationId,
      secrets.reservationCookieSecret
    );
    response.cookies.set(RESERVATION_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });

    return response;
  } catch (err) {
    if (err instanceof ConfigurationError) {
      return apiError(503, err.code, err.message);
    }
    console.error(
      "[founding/verify-otp] unexpected error:",
      err instanceof Error ? err.message : "unknown error"
    );
    return apiError(
      500,
      "INTERNAL_ERROR",
      "An unexpected error occurred during verification."
    );
  }
}
