import type { NextRequest } from "next/server";
import {
  RedeemCodeSchema,
  normalizeEmail,
} from "@/lib/founding/contracts";
import { hashAccessCode } from "@/lib/server/crypto";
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

interface RedeemRpcRow {
  result_code: string;
  registration_id: string | null;
  redeemed_at: string | null;
}

/**
 * Future redemption endpoint.
 * Enforces:
 *   1. Authenticated Supabase user Bearer token (verified server-side)
 *   2. Exact verified email match between account and Founding Access Code
 *   3. Pre-zero server-verified eligibility (`deadline_eligible = true`)
 *   4. Atomic single-use redemption via unique constraint + row lock
 */
export async function POST(request: NextRequest) {
  if (!verifySameOrigin(request)) {
    return apiError(403, "FORBIDDEN_ORIGIN", "Cross-origin request rejected.");
  }

  const authHeader = request.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!bearerToken) {
    return apiError(
      401,
      "UNAUTHENTICATED",
      "Sign in with your verified email account to redeem a Founding Access Code."
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }

  const parsed = RedeemCodeSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(
      422,
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Invalid Founding Access Code."
    );
  }

  try {
    const secrets = getCryptoSecrets();
    const supabase = getSupabaseAdminClient();
    const clientIp = getClientIp(request);

    // Verify caller identity strictly through Supabase Auth
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser(bearerToken);

    if (userError || !user || !user.email || !user.email_confirmed_at) {
      return apiError(
        401,
        "ACCOUNT_NOT_VERIFIED",
        "A verified Flyig account is required to redeem a Founding Access Code."
      );
    }

    const verifiedEmail = normalizeEmail(user.email);

    const limit = await checkAndRecordRateLimit(supabase, {
      scope: "redeem_ip",
      key: clientIp,
      secret: secrets.rateLimitHashSecret,
      limit: 10,
      windowSeconds: 900,
    });
    if (!limit.allowed) {
      return apiError(
        429,
        "RATE_LIMITED",
        `Too many redemption attempts. Please wait ${limit.retryAfterSeconds}s.`
      );
    }

    const codeHash = hashAccessCode(
      parsed.data.accessCode,
      secrets.accessCodeHashSecret
    );

    const { data: rpcRows, error: rpcError } = await supabase.rpc(
      "redeem_founding_code",
      {
        p_access_code_hash: codeHash,
        p_verified_account_id: user.id,
        p_verified_email_normalized: verifiedEmail,
        p_metadata: parsed.data.metadata ?? {},
      }
    );

    if (rpcError) {
      console.error("[founding/redeem] rpc error:", rpcError.message);
      return apiError(500, "DATABASE_ERROR", "Unable to redeem access code.");
    }

    const row = (Array.isArray(rpcRows) ? rpcRows[0] : rpcRows) as
      | RedeemRpcRow
      | undefined;

    if (!row) {
      return apiError(500, "DATABASE_ERROR", "Redemption returned no result.");
    }

    switch (row.result_code) {
      case "CODE_NOT_FOUND":
        return apiError(404, "CODE_NOT_FOUND", "Invalid Founding Access Code.");
      case "ACCOUNT_MISMATCH":
        return apiError(
          403,
          "ACCOUNT_MISMATCH",
          "This Founding Access Code can only be redeemed by the verified email it was issued to."
        );
      case "NOT_ELIGIBLE":
        return apiError(
          403,
          "NOT_ELIGIBLE",
          "This registration is not eligible for Founding Access."
        );
      case "ALREADY_REDEEMED":
        return apiError(
          409,
          "ALREADY_REDEEMED",
          "This Founding Access Code has already been redeemed."
        );
      case "NOT_VERIFIED":
        return apiError(
          403,
          "NOT_VERIFIED",
          "This registration was never verified before the deadline."
        );
      case "REDEEMED":
        return jsonNoStore({
          ok: true,
          registrationId: row.registration_id,
          redeemedAt: row.redeemed_at,
        });
      default:
        return apiError(500, "REDEMPTION_FAILED", "Unable to redeem code.");
    }
  } catch (err) {
    if (err instanceof ConfigurationError) {
      return apiError(503, err.code, err.message);
    }
    console.error(
      "[founding/redeem] unexpected error:",
      err instanceof Error ? err.message : "unknown error"
    );
    return apiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
}
