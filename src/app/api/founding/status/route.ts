import type { NextRequest } from "next/server";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import type { FoundingStatusResponse } from "@/lib/founding/contracts";
import {
  RESERVATION_COOKIE_NAME,
  verifyReservationCookie,
} from "@/lib/server/crypto";
import { getCloudflareRuntimeEnv } from "@/lib/server/d1";
import { getOptionalReservationCookieSecret } from "@/lib/server/env";
import { jsonNoStore } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const serverTimeMs = Date.now();
  const isOpen = serverTimeMs < TARGET_TIMESTAMP_MS;

  const runtimeEnv = await getCloudflareRuntimeEnv();
  const cookieSecret = getOptionalReservationCookieSecret(runtimeEnv);
  const rawCookie = request.cookies.get(RESERVATION_COOKIE_NAME)?.value;
  const verifiedPayload =
    cookieSecret && rawCookie
      ? verifyReservationCookie(rawCookie, cookieSecret)
      : null;

  return jsonNoStore<FoundingStatusResponse>({
    isOpen,
    serverTimeMs,
    targetMs: TARGET_TIMESTAMP_MS,
    isReserved: verifiedPayload !== null,
  });
}
