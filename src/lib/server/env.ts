import { getCloudflareContext } from "@opennextjs/cloudflare";

export class ConfigurationError extends Error {
  public readonly code = "SERVICE_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export type RuntimeEnvRecord = Partial<Record<string, unknown>>;

const MIN_SECRET_LENGTH = 32;

export async function getCloudflareRuntimeEnv(): Promise<
  RuntimeEnvRecord | undefined
> {
  try {
    const context = await getCloudflareContext({ async: true });
    return (context?.env as unknown as RuntimeEnvRecord | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

function readNonEmpty(
  name: string,
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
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

export function isProductionRuntime(runtimeEnv?: RuntimeEnvRecord): boolean {
  const explicit = readNonEmpty("ENVIRONMENT", runtimeEnv)?.toLowerCase();
  if (explicit === "development" || explicit === "test") {
    return false;
  }
  if (explicit === "production") {
    return true;
  }
  return process.env.NODE_ENV === "production";
}

export interface PythonBackendConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
}

export function getPythonBackendConfig(
  runtimeEnv?: RuntimeEnvRecord
): PythonBackendConfig {
  const rawUrl = readNonEmpty("PYTHON_BACKEND_URL", runtimeEnv);
  if (!rawUrl) {
    throw new ConfigurationError(
      "Email verification service (PYTHON_BACKEND_URL) is not configured."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigurationError("PYTHON_BACKEND_URL must be a valid URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigurationError("PYTHON_BACKEND_URL must use http or https.");
  }

  const apiKey = readNonEmpty("PYTHON_API_KEY", runtimeEnv);
  if (isProductionRuntime(runtimeEnv)) {
    if (!apiKey || apiKey.length < MIN_SECRET_LENGTH) {
      throw new ConfigurationError(
        "PYTHON_API_KEY must be configured (32+ characters) in production."
      );
    }
  }

  const baseUrl = rawUrl.replace(/\/+$/, "");
  return apiKey ? { baseUrl, apiKey } : { baseUrl };
}

export function getReservationCookieSecret(
  runtimeEnv?: RuntimeEnvRecord
): string {
  const secret = readNonEmpty("RESERVATION_COOKIE_SECRET", runtimeEnv);
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigurationError(
      "RESERVATION_COOKIE_SECRET must be configured (32+ characters)."
    );
  }
  return secret;
}

export function getOptionalReservationCookieSecret(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  const secret = readNonEmpty("RESERVATION_COOKIE_SECRET", runtimeEnv);
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    return undefined;
  }
  return secret;
}

export function getConfiguredAppOrigin(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  return readNonEmpty("APP_ORIGIN", runtimeEnv);
}
