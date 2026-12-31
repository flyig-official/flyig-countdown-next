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
  signReservationCookie,
} from "@/lib/server/crypto";
import { sendFoundingConfirmationEmail } from "@/lib/server/email";
import { ConfigurationError, getCryptoSecrets } from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { checkAndRecordRateLimit } from "@/lib/server/rate-limit";
import { getSupabaseAdminClient } from "@/lib/server/supabase";

export const dynamic = "force-dynamic";

interface VerifyRpcRow {
  result_code: string;
  registration_id: string | null;
  full_name: string | null;
  email_display: string | null;
  attempts_remaining: number;
}

export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) {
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
    const secrets = getCryptoSecrets();
    const supabase = getSupabaseAdminClient();
    const clientIp = getClientIp(request);

    // Rate limit verification attempts per IP & email
    const ipLimit = await checkAndRecordRateLimit(supabase, {
      scope: "otp_verify_ip",
      key: clientIp,
      secret: secrets.rateLimitHashSecret,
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

    const emailLimit = await checkAndRecordRateLimit(supabase, {
      scope: "otp_verify_email",
      key: email,
      secret: secrets.rateLimitHashSecret,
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
    const deadlineIso = new Date(TARGET_TIMESTAMP_MS).toISOString();

    const { data: rpcRows, error: rpcError } = await supabase.rpc(
      "verify_founding_otp",
      {
        p_email_normalized: email,
        p_otp_hash: otpHash,
        p_access_code_hash: accessCodeHash,
        p_access_code_last4: accessCodeLast4,
        p_deadline: deadlineIso,
      }
    );

    if (rpcError) {
      console.error("[founding/verify-otp] rpc error:", rpcError.message);
      return apiError(
        500,
        "DATABASE_ERROR",
        "Verification could not be completed right now."
      );
    }

    const row = (Array.isArray(rpcRows) ? rpcRows[0] : rpcRows) as
      | VerifyRpcRow
      | undefined;

    if (!row) {
      return apiError(500, "DATABASE_ERROR", "Verification returned no result.");
    }

    switch (row.result_code) {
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
          row.attempts_remaining > 0
            ? `Incorrect code. ${row.attempts_remaining} attempt${row.attempts_remaining === 1 ? "" : "s"} remaining.`
            : "Incorrect code. Please request a new verification code.",
          { attemptsRemaining: row.attempts_remaining }
        );
      case "VERIFIED":
        break;
      default:
        return apiError(500, "VERIFICATION_FAILED", "Unable to verify code.");
    }

    const registrationId = row.registration_id;
    const fullName = row.full_name ?? "Founding Member";
    const verifiedEmail = row.email_display ?? email;

    if (!registrationId) {
      return apiError(500, "DATABASE_ERROR", "Missing registration record.");
    }

    // Attempt real personalized confirmation email delivery & persist honest status
    let emailDelivery: { status: "sent" | "failed"; error?: string };
    try {
      const sendResult = await sendFoundingConfirmationEmail({
        to: verifiedEmail,
        fullName,
        accessCode,
      });

      await supabase
        .from("founding_registrations")
        .update({
          email_delivery_status: "sent",
          email_delivery_provider: sendResult.provider,
          email_delivery_error: null,
          email_sent_at: new Date().toISOString(),
        })
        .eq("id", registrationId);

      emailDelivery = { status: "sent" };
    } catch (emailErr) {
      const safeReason =
        emailErr instanceof Error ? emailErr.message.slice(0, 200) : "Email delivery failed";
      console.error("[founding/verify-otp] confirmation email failed:", safeReason);

      await supabase
        .from("founding_registrations")
        .update({
          email_delivery_status: "failed",
          email_delivery_error: safeReason,
        })
        .eq("id", registrationId);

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
