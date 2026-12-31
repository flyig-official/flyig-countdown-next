import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

// Unambiguous uppercase alphanumeric alphabet (excludes 0/O, 1/I/L)
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function generateOtpCode(): string {
  const num = randomInt(0, 1_000_000);
  return String(num).padStart(6, "0");
}

function generateCodeGroup(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[i] ?? 0;
    const ch = CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? "A";
    out += ch;
  }
  return out;
}

export function generateFoundingAccessCode(): string {
  return `FLYIG-${generateCodeGroup(4)}-${generateCodeGroup(4)}-${generateCodeGroup(4)}`;
}

export function hmacSha256Hex(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value, "utf8").digest("hex");
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function hashOtp(emailNormalized: string, otpCode: string, secret: string): string {
  return hmacSha256Hex(`otp:v1:${emailNormalized}:${otpCode}`, secret);
}

export function hashAccessCode(accessCode: string, secret: string): string {
  return hmacSha256Hex(`code:v1:${accessCode.trim().toUpperCase()}`, secret);
}

export function hashRateLimitKey(scope: string, rawKey: string, secret: string): string {
  return hmacSha256Hex(`rl:v1:${scope}:${rawKey}`, secret);
}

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
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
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
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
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
