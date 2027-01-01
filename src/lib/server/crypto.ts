import { createHmac, timingSafeEqual } from "node:crypto";

export const RESERVATION_COOKIE_NAME = "flyig_founding_reserved";

export interface ReservationCookiePayload {
  readonly rid: string;
  readonly iat: number;
}

export function signReservationCookie(
  registrationId: string,
  secret: string
): string {
  const payload: ReservationCookiePayload = {
    rid: registrationId,
    iat: Date.now(),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  const sig = createHmac("sha256", secret)
    .update(encoded, "utf8")
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyReservationCookie(
  rawCookie: string | undefined,
  secret: string
): ReservationCookiePayload | null {
  if (!rawCookie) return null;
  const parts = rawCookie.split(".");
  if (parts.length !== 2) return null;

  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = createHmac("sha256", secret)
    .update(encoded, "utf8")
    .digest("base64url");

  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    sigBuf.length !== expectedBuf.length ||
    !timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "rid" in parsed &&
      typeof parsed.rid === "string" &&
      "iat" in parsed &&
      typeof parsed.iat === "number"
    ) {
      return { rid: parsed.rid, iat: parsed.iat };
    }
    return null;
  } catch {
    return null;
  }
}
