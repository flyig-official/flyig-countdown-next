import type { NextRequest } from "next/server";
import { RedeemCodeSchema } from "@/lib/founding/contracts";
import { verifyAccountIdentityFromBearerToken } from "@/lib/server/auth";
import { hashAccessCode, hashRateLimitKey } from "@/lib/server/crypto";
import { getCloudflareRuntimeEnv } from "@/lib/server/d1";
import { ConfigurationError, getCryptoSecrets } from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { getFoundingStore } from "@/lib/server/storage";

export const dynamic = "force-dynamic";

/**
 * Founding Access redemption endpoint.
 * Enforces:
 *   1. Authenticated, email-verified user Bearer token (via preserved auth provider)
 *   2. Exact verified email match between account and Founding Access Code
 *   3. Pre-zero server-verified eligibility (`deadline_eligible = 1`)
 *   4. Atomic single-use redemption in D1 (or rollback store)
 */
export async function POST(request: NextRequest) {
  const runtimeEnv = await getCloudflareRuntimeEnv();

  if (!verifySameOrigin(request, runtimeEnv)) {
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
    const secrets = getCryptoSecrets(runtimeEnv);
    const store = await getFoundingStore(runtimeEnv);
    const clientIp = getClientIp(request);

    // Preserve verified account identity verification (D1 is not an auth provider)
    const identity = await verifyAccountIdentityFromBearerToken(
      bearerToken,
      runtimeEnv
    );
    if (!identity) {
      return apiError(
        401,
        "ACCOUNT_NOT_VERIFIED",
        "A verified Flyig account is required to redeem a Founding Access Code."
      );
    }

    const limit = await store.checkAndRecordRateLimit({
      scope: "redeem_ip",
      keyHash: hashRateLimitKey("redeem_ip", clientIp, secrets.rateLimitHashSecret),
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

    const result = await store.redeemFoundingCode({
      accessCodeHash: codeHash,
      verifiedAccountId: identity.accountId,
      verifiedEmailNormalized: identity.emailNormalized,
      ...(parsed.data.metadata !== undefined
        ? { metadata: parsed.data.metadata }
        : {}),
    });

    switch (result.resultCode) {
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
          registrationId: result.registrationId,
          redeemedAt: result.redeemedAt,
        });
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
