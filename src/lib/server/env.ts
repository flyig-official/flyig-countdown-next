export class ConfigurationError extends Error {
  public readonly code = "SERVICE_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export type RuntimeEnvRecord = Partial<Record<string, unknown>>;

function readNonEmpty(name: string, runtimeEnv?: RuntimeEnvRecord): string | undefined {
  const fromRuntime = runtimeEnv?.[name];
  if (typeof fromRuntime === "string") {
    const trimmed = fromRuntime.trim();
    if (trimmed.length > 0) return trimmed;
  }

  const raw = process.env[name];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export type StorageBackend = "d1" | "supabase";

export function getStorageBackend(runtimeEnv?: RuntimeEnvRecord): StorageBackend {
  const raw = (readNonEmpty("STORAGE_BACKEND", runtimeEnv) ?? "supabase").toLowerCase();
  if (raw === "d1" || raw === "supabase") {
    return raw;
  }
  throw new ConfigurationError(
    `Unsupported STORAGE_BACKEND "${raw}". Expected "d1" or "supabase".`
  );
}

export function getSupabaseConfig(
  runtimeEnv?: RuntimeEnvRecord
): { url: string; serviceRoleKey: string } {
  const url = readNonEmpty("SUPABASE_URL", runtimeEnv);
  const serviceRoleKey = readNonEmpty("SUPABASE_SERVICE_ROLE_KEY", runtimeEnv);

  if (!url || !serviceRoleKey) {
    throw new ConfigurationError(
      "Account authentication / Supabase configuration is missing on the server."
    );
  }

  return { url, serviceRoleKey };
}

export function getCryptoSecrets(runtimeEnv?: RuntimeEnvRecord): {
  otpHashSecret: string;
  accessCodeHashSecret: string;
  reservationCookieSecret: string;
  rateLimitHashSecret: string;
} {
  const otpHashSecret = readNonEmpty("OTP_HASH_SECRET", runtimeEnv);
  const accessCodeHashSecret = readNonEmpty("ACCESS_CODE_HASH_SECRET", runtimeEnv);
  const reservationCookieSecret = readNonEmpty(
    "RESERVATION_COOKIE_SECRET",
    runtimeEnv
  );
  const rateLimitHashSecret = readNonEmpty("RATE_LIMIT_HASH_SECRET", runtimeEnv);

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

export function getOptionalReservationCookieSecret(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  return readNonEmpty("RESERVATION_COOKIE_SECRET", runtimeEnv);
}

export interface GmailEmailProviderConfig {
  readonly provider: "gmail";
  readonly host: "smtp.gmail.com";
  readonly port: 465;
  readonly secure: true;
  readonly user: string;
  readonly appPassword: string;
  readonly from: string;
  readonly replyTo?: string;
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
  | GmailEmailProviderConfig
  | ResendEmailProviderConfig
  | AppsScriptEmailProviderConfig;

export function getEmailProviderConfig(
  runtimeEnv?: RuntimeEnvRecord
): EmailProviderConfig {
  const provider = (readNonEmpty("EMAIL_PROVIDER", runtimeEnv) ?? "gmail").toLowerCase();
  const from = readNonEmpty("EMAIL_FROM", runtimeEnv);
  const replyTo = readNonEmpty("EMAIL_REPLY_TO", runtimeEnv);

  if (provider === "gmail") {
    const user = readNonEmpty("GMAIL_USER", runtimeEnv);
    const appPassword = readNonEmpty("GMAIL_APP_PASSWORD", runtimeEnv);

    if (!user || !appPassword) {
      throw new ConfigurationError(
        "Email delivery service (Gmail SMTP) is not configured."
      );
    }

    const effectiveFrom = from ?? `Flyig <${user}>`;
    return replyTo
      ? {
          provider: "gmail",
          host: "smtp.gmail.com",
          port: 465,
          secure: true,
          user,
          appPassword,
          from: effectiveFrom,
          replyTo,
        }
      : {
          provider: "gmail",
          host: "smtp.gmail.com",
          port: 465,
          secure: true,
          user,
          appPassword,
          from: effectiveFrom,
        };
  }

  if (provider === "appsscript") {
    const url = readNonEmpty("APPS_SCRIPT_URL", runtimeEnv);
    const secret = readNonEmpty("APPS_SCRIPT_SECRET", runtimeEnv);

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

    const apiKey = readNonEmpty("RESEND_API_KEY", runtimeEnv);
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
    `Unsupported EMAIL_PROVIDER "${provider}". Expected "gmail", "appsscript", or "resend".`
  );
}

export interface TurnstileConfig {
  readonly enabled: boolean;
  readonly secretKey?: string;
}

export function getTurnstileConfig(
  runtimeEnv?: RuntimeEnvRecord
): TurnstileConfig {
  const secretKey = readNonEmpty("TURNSTILE_SECRET_KEY", runtimeEnv);
  const enabledFlag =
    (readNonEmpty("TURNSTILE_ENABLED", runtimeEnv) ?? "false").toLowerCase() ===
    "true";

  if (enabledFlag && !secretKey) {
    throw new ConfigurationError(
      "Turnstile is enabled but TURNSTILE_SECRET_KEY is not configured."
    );
  }

  if (secretKey) {
    return { enabled: true, secretKey };
  }

  return { enabled: false };
}

export function getConfiguredAppOrigin(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  return readNonEmpty("APP_ORIGIN", runtimeEnv);
}
