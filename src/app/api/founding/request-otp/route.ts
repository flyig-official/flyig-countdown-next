import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import {
  RequestOtpSchema,
  type RequestOtpSuccessResponse,
} from "@/lib/founding/contracts";
import { getCloudflareRuntimeEnv } from "@/lib/server/env";
import {
  apiError,
  getClientIp,
  jsonNoStore,
  verifySameOrigin,
} from "@/lib/server/http";
import { callPythonBackend } from "@/lib/server/python-proxy";

export const dynamic = "force-dynamic";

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

  const result = await callPythonBackend<RequestOtpSuccessResponse>(
    "/otp/request",
    {
      fullName: parsed.data.fullName,
      email: parsed.data.email,
      clientIp: getClientIp(request),
    },
    runtimeEnv
  );

  if (!result.ok) {
    return result.response;
  }

  return jsonNoStore<RequestOtpSuccessResponse>(result.data, result.status);
}
