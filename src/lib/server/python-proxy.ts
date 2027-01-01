import type { ApiErrorBody } from "@/lib/founding/contracts";
import {
  ConfigurationError,
  getPythonBackendConfig,
  type RuntimeEnvRecord,
} from "@/lib/server/env";
import { apiError } from "@/lib/server/http";

export interface PythonProxySuccess<T> {
  readonly ok: true;
  readonly status: number;
  readonly data: T;
}

export interface PythonProxyFailure {
  readonly ok: false;
  readonly response: ReturnType<typeof apiError>;
}

/**
 * Forward founding verification JSON calls from Cloudflare Workers to the
 * Python + Redis backend without exposing backend URLs or API keys to browsers.
 */
export async function callPythonBackend<T>(
  path: string,
  payload: Record<string, unknown>,
  runtimeEnv?: RuntimeEnvRecord
): Promise<PythonProxySuccess<T> | PythonProxyFailure> {
  let config: ReturnType<typeof getPythonBackendConfig>;
  try {
    config = getPythonBackendConfig(runtimeEnv);
  } catch (err) {
    if (err instanceof ConfigurationError) {
      return { ok: false, response: apiError(503, err.code, err.message) };
    }
    return {
      ok: false,
      response: apiError(500, "INTERNAL_ERROR", "Server configuration error."),
    };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (config.apiKey) {
    headers["X-API-Key"] = config.apiKey;
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    console.error(
      "[python-proxy] request failed:",
      err instanceof Error ? err.message : "network error"
    );
    return {
      ok: false,
      response: apiError(
        502,
        "BACKEND_UNREACHABLE",
        "Email verification service is temporarily unreachable. Please try again."
      ),
    };
  }

  const body = (await upstream.json().catch(() => null)) as
    | (T & { error?: ApiErrorBody["error"] })
    | ApiErrorBody
    | null;

  if (!upstream.ok || !body || ("error" in body && body.error)) {
    const errObj = body && "error" in body ? body.error : undefined;
    return {
      ok: false,
      response: apiError(
        upstream.status >= 400 ? upstream.status : 502,
        errObj?.code ?? "BACKEND_ERROR",
        errObj?.message ?? "Verification request failed. Please try again.",
        errObj?.details
      ),
    };
  }

  return { ok: true, status: upstream.status, data: body as T };
}
