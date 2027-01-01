import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import {
  VerifyOtpSchema,
  type VerifyOtpSuccessResponse,
} from "@/lib/founding/contracts";
import {
  RESERVATION_COOKIE_NAME,
  signReservationCookie,
} from "@/lib/server/crypto";
import {
  ConfigurationError,
  getCloudflareRuntimeEnv,
  getOptionalReservationCookieSecret,
  getReservationCookieSecret,
  isProductionRuntime,
} from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { callPythonBackend } from "@/lib/server/python-proxy";

export const dynamic = "force-dynamic";

type PythonVerifyPayload = VerifyOtpSuccessResponse & {
  readonly registrationId?: string;
};

export async function POST(request: NextRequest) {
  const runtimeEnv = await getCloudflareRuntimeEnv();

  if (!verifySameOrigin(request, runtimeEnv)) {
    return apiError(403, "FORBIDDEN_ORIGIN", "Cross-origin request rejected.");
  }

  if (Date.now() >= TARGET_TIMESTAMP_MS) {
    return apiError(
      410,
      "DEADLINE_PASSED",
      "The Founding Access window closed when the countdown reached zero."
    );
  }

  let cookieSecret: string | undefined;
  try {
    cookieSecret = isProductionRuntime(runtimeEnv)
      ? getReservationCookieSecret(runtimeEnv)
      : getOptionalReservationCookieSecret(runtimeEnv);
  } catch (err) {
    if (err instanceof ConfigurationError) {
      return apiError(503, err.code, err.message);
    }
    return apiError(500, "INTERNAL_ERROR", "Server configuration error.");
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

  const result = await callPythonBackend<PythonVerifyPayload>(
    "/otp/verify",
    {
      email: parsed.data.email,
      code: parsed.data.code,
      clientIp: getClientIp(request),
    },
    runtimeEnv
  );

  if (!result.ok) {
    return result.response;
  }

  const payload: VerifyOtpSuccessResponse = {
    ok: true,
    member: result.data.member,
  };
  const response = jsonNoStore<VerifyOtpSuccessResponse>(payload, result.status);

  if (cookieSecret) {
    const registrationId = result.data.registrationId ?? parsed.data.email;
    const cookieValue = signReservationCookie(registrationId, cookieSecret);
    response.cookies.set(RESERVATION_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      sameSite: "lax",
      secure: isProductionRuntime(runtimeEnv),
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });
  }

  return response;
}
