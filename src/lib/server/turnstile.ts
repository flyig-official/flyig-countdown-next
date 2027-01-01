import { getTurnstileConfig, type RuntimeEnvRecord } from "@/lib/server/env";

interface TurnstileVerifyResponse {
  success?: boolean;
  "error-codes"?: string[];
}

/**
 * Optional Cloudflare Turnstile verification.
 * Inactive when TURNSTILE_SECRET_KEY is not configured; enforces token validity
 * strictly when configured or TURNSTILE_ENABLED=true.
 */
export async function verifyTurnstileIfConfigured(params: {
  readonly token?: string | undefined;
  readonly remoteIp?: string;
  readonly runtimeEnv?: RuntimeEnvRecord;
}): Promise<{ readonly verified: true } | { readonly verified: false; readonly message: string }> {
  const config = getTurnstileConfig(params.runtimeEnv);
  if (!config.enabled || !config.secretKey) {
    return { verified: true };
  }

  const token = params.token?.trim();
  if (!token) {
    return {
      verified: false,
      message: "Please complete the security verification check and try again.",
    };
  }

  const formData = new URLSearchParams();
  formData.set("secret", config.secretKey);
  formData.set("response", token);
  if (params.remoteIp && params.remoteIp !== "unknown") {
    formData.set("remoteip", params.remoteIp);
  }

  let response: Response;
  try {
    response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString(),
        signal: AbortSignal.timeout(8_000),
      }
    );
  } catch {
    return {
      verified: false,
      message: "Security verification service timed out. Please try again.",
    };
  }

  if (!response.ok) {
    return {
      verified: false,
      message: "Unable to verify security check right now. Please try again.",
    };
  }

  const data = (await response.json().catch(() => null)) as
    | TurnstileVerifyResponse
    | null;

  if (!data?.success) {
    return {
      verified: false,
      message: "Security verification failed. Please refresh and try again.",
    };
  }

  return { verified: true };
}
