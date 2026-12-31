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

export interface ResendEmailProviderConfig {
  readonly provider: "resend";
  readonly apiKey: string;
  readonly from: string;
  readonly replyTo?: string;
}

export interface AppsScriptEmailProviderConfig {
  readonly provider: "appsscript";
  readonly url: string;
  readonly secret: string;
  readonly from?: string;
  readonly replyTo?: string;
}

export type EmailProviderConfig =
  | ResendEmailProviderConfig
  | AppsScriptEmailProviderConfig;

export function getEmailProviderConfig(): EmailProviderConfig {
  const provider = (readNonEmpty("EMAIL_PROVIDER") ?? "resend").toLowerCase();
  const from = readNonEmpty("EMAIL_FROM");
  const replyTo = readNonEmpty("EMAIL_REPLY_TO");

  if (provider === "appsscript") {
    const url = readNonEmpty("APPS_SCRIPT_URL");
    const secret = readNonEmpty("APPS_SCRIPT_SECRET");

    if (!url || !secret) {
      throw new ConfigurationError(
        "Email delivery service (Apps Script) is not configured."
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new ConfigurationError(
        "Email delivery service (Apps Script) URL is invalid."
      );
    }

    if (parsedUrl.protocol !== "https:") {
      throw new ConfigurationError(
        "Email delivery service (Apps Script) URL must use HTTPS."
      );
    }

    const config: {
      provider: "appsscript";
      url: string;
      secret: string;
      from?: string;
      replyTo?: string;
    } = {
      provider: "appsscript",
      url,
      secret,
    };
    if (from) config.from = from;
    if (replyTo) config.replyTo = replyTo;
    return config;
  }

  if (provider === "resend") {
    if (!from) {
      throw new ConfigurationError(
        "Email delivery sender address is not configured."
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

  throw new ConfigurationError(
    `Unsupported EMAIL_PROVIDER "${provider}" for Cloudflare Workers. Use EMAIL_PROVIDER="appsscript" or "resend".`
  );
}

export function getConfiguredAppOrigin(): string | undefined {
  return readNonEmpty("APP_ORIGIN");
}
