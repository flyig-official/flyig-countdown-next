import { normalizeEmail } from "@/lib/founding/contracts";
import type { RuntimeEnvRecord } from "@/lib/server/env";
import { getSupabaseAdminClient } from "@/lib/server/supabase";

export interface VerifiedAccountIdentity {
  readonly accountId: string;
  readonly emailNormalized: string;
}

/**
 * Preserves existing verified account identity verification for code redemption.
 * D1 alone is not an authentication provider; keep using verified Supabase Auth
 * tokens until a dedicated auth provider replaces it.
 */
export async function verifyAccountIdentityFromBearerToken(
  bearerToken: string,
  runtimeEnv?: RuntimeEnvRecord
): Promise<VerifiedAccountIdentity | null> {
  const supabase = getSupabaseAdminClient(runtimeEnv);
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(bearerToken);

  if (error || !user || !user.email || !user.email_confirmed_at) {
    return null;
  }

  return {
    accountId: user.id,
    emailNormalized: normalizeEmail(user.email),
  };
}
