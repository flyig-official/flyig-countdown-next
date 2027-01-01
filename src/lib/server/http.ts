import { NextResponse, type NextRequest } from "next/server";
import type { ApiErrorBody } from "@/lib/founding/contracts";
import {
  getConfiguredAppOrigin,
  type RuntimeEnvRecord,
} from "@/lib/server/env";

export function jsonNoStore<T>(body: T, status = 200): NextResponse<T> {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
    },
  });
}

export function apiError(
  status: number,
  code: string,
  message: string,
  details?: unknown
): NextResponse<ApiErrorBody> {
  const error = details === undefined ? { code, message } : { code, message, details };
  return jsonNoStore<ApiErrorBody>({ error }, status);
}

/**
 * Same-origin CSRF guard for state-mutating routes.
 */
export function verifySameOrigin(
  request: NextRequest,
  runtimeEnv?: RuntimeEnvRecord
): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const origin = request.headers.get("origin");
  if (!origin) {
    // Allow non-browser server-to-server calls (e.g., future /redeem) when no Origin is sent.
    return true;
  }

  const allowedOrigin = getConfiguredAppOrigin(runtimeEnv);
  if (allowedOrigin) {
    return origin === allowedOrigin;
  }

  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!host) return false;

  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host === host;
  } catch {
    return false;
  }
}

export function getClientIp(request: NextRequest): string {
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}
