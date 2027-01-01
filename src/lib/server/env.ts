import { getCloudflareContext } from "@opennextjs/cloudflare";

export class ConfigurationError extends Error {
  public readonly code = "SERVICE_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

export type RuntimeEnvRecord = Partial<Record<string, unknown>>;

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
    throw new ConfigurationError(
      "PYTHON_BACKEND_URL must use http or https."
    );
  }

  const baseUrl = rawUrl.replace(/\/+$/, "");
  const apiKey = readNonEmpty("PYTHON_API_KEY", runtimeEnv);
  return apiKey ? { baseUrl, apiKey } : { baseUrl };
}

export function getOptionalReservationCookieSecret(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  return readNonEmpty("RESERVATION_COOKIE_SECRET", runtimeEnv);
}

export function getConfiguredAppOrigin(
  runtimeEnv?: RuntimeEnvRecord
): string | undefined {
  return readNonEmpty("APP_ORIGIN", runtimeEnv);
}
