export class ConfigurationError extends Error {
  public readonly code = "SERVICE_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

function readNonEmpty(name: string): string | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getSupabaseConfig(): { url: string; serviceRoleKey: string } {
  const url = readNonEmpty("SUPABASE_URL");
  const serviceRoleKey = readNonEmpty("SUPABASE_SERVICE_ROLE_KEY");

  if (!url || !serviceRoleKey) {
    throw new ConfigurationError(
      "Registration storage is not configured. Please contact support."
    );
  }

  return { url, serviceRoleKey };
}

export function getCryptoSecrets(): {
  otpHashSecret: string;
  accessCodeHashSecret: string;
  reservationCookieSecret: string;
  rateLimitHashSecret: string;
} {
  const otpHashSecret = readNonEmpty("OTP_HASH_SECRET");
  const accessCodeHashSecret = readNonEmpty("ACCESS_CODE_HASH_SECRET");
  const reservationCookieSecret = readNonEmpty("RESERVATION_COOKIE_SECRET");
  const rateLimitHashSecret = readNonEmpty("RATE_LIMIT_HASH_SECRET");

  if (
    !otpHashSecret ||
    !accessCodeHashSecret ||
    !reservationCookieSecret ||
    !rateLimitHashSecret
  ) {
    throw new ConfigurationError(
      "Security secrets are not configured on the server."
    );
  }

  return {
    otpHashSecret,
    accessCodeHashSecret,
    reservationCookieSecret,
    rateLimitHashSecret,
  };
}

export function getOptionalReservationCookieSecret(): string | undefined {
  return readNonEmpty("RESERVATION_COOKIE_SECRET");
}

export interface EmailProviderConfig {
  readonly provider: "resend";
  readonly apiKey: string;
  readonly from: string;
  readonly replyTo?: string;
}

export function getEmailProviderConfig(): EmailProviderConfig {
  const provider = (readNonEmpty("EMAIL_PROVIDER") ?? "resend").toLowerCase();
  const from = readNonEmpty("EMAIL_FROM");
  const replyTo = readNonEmpty("EMAIL_REPLY_TO");

  if (!from) {
    throw new ConfigurationError(
      "Email delivery sender address is not configured."
    );
  }

  if (provider !== "resend") {
    throw new ConfigurationError(
      `Unsupported EMAIL_PROVIDER "${provider}" for Cloudflare Workers. Use EMAIL_PROVIDER="resend" (HTTP fetch API).`
    );
  }

  const apiKey = readNonEmpty("RESEND_API_KEY");
  if (!apiKey) {
    throw new ConfigurationError(
      "Email delivery service (Resend) is not configured."
    );
  }
  return replyTo
    ? { provider: "resend", apiKey, from, replyTo }
    : { provider: "resend", apiKey, from };
}

export function getConfiguredAppOrigin(): string | undefined {
  return readNonEmpty("APP_ORIGIN");
}
