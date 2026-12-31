import type { SupabaseClient } from "@supabase/supabase-js";
import { hashRateLimitKey } from "@/lib/server/crypto";

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

/**
 * DB-backed sliding-window rate limiter (safe across serverless/multi-instance).
 */
export async function checkAndRecordRateLimit(
  supabase: SupabaseClient,
  options: {
    readonly scope: string;
    readonly key: string;
    readonly secret: string;
    readonly limit: number;
    readonly windowSeconds: number;
  }
): Promise<RateLimitResult> {
  const keyHash = hashRateLimitKey(options.scope, options.key, options.secret);
  const windowStartIso = new Date(
    Date.now() - options.windowSeconds * 1000
  ).toISOString();

  const { data: recent, error: countError } = await supabase
    .from("rate_limit_events")
    .select("created_at")
    .eq("scope", options.scope)
    .eq("key_hash", keyHash)
    .gte("created_at", windowStartIso)
    .order("created_at", { ascending: true });

  if (countError) {
    throw new Error(`Rate limit lookup failed: ${countError.message}`);
  }

  const rows = recent ?? [];
  if (rows.length >= options.limit) {
    const oldest = rows[0]?.created_at;
    const oldestMs = oldest ? new Date(oldest).getTime() : Date.now();
    const retryMs = oldestMs + options.windowSeconds * 1000 - Date.now();
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
    };
  }

  const { error: insertError } = await supabase.from("rate_limit_events").insert({
    scope: options.scope,
    key_hash: keyHash,
  });

  if (insertError) {
    throw new Error(`Rate limit write failed: ${insertError.message}`);
  }

  return { allowed: true, retryAfterSeconds: 0 };
}
