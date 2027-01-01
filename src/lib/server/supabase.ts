import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseConfig, type RuntimeEnvRecord } from "@/lib/server/env";

let cachedClient: SupabaseClient | null = null;
let cachedKey = "";

/**
 * Server-only Supabase admin client using service_role.
 * Preserved for verified account authentication checks (/api/founding/redeem)
 * and optional STORAGE_BACKEND=supabase rollback.
 * Never import this file from any Client Component.
 */
export function getSupabaseAdminClient(
  runtimeEnv?: RuntimeEnvRecord
): SupabaseClient {
  const { url, serviceRoleKey } = getSupabaseConfig(runtimeEnv);
  const cacheKey = `${url}:${serviceRoleKey.slice(-8)}`;
  if (cachedClient && cachedKey === cacheKey) return cachedClient;

  cachedKey = cacheKey;
  cachedClient = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return cachedClient;
}
