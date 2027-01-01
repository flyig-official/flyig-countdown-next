import { getD1Database } from "@/lib/server/d1";
import { getStorageBackend, type RuntimeEnvRecord } from "@/lib/server/env";
import { D1FoundingStore } from "@/lib/server/storage/d1-store";
import { SupabaseFoundingStore } from "@/lib/server/storage/supabase-store";
import type { FoundingStore } from "@/lib/server/storage/types";
import { getSupabaseAdminClient } from "@/lib/server/supabase";

export async function getFoundingStore(
  runtimeEnv?: RuntimeEnvRecord
): Promise<FoundingStore> {
  const backend = getStorageBackend(runtimeEnv);
  if (backend === "supabase") {
    return new SupabaseFoundingStore(getSupabaseAdminClient(runtimeEnv));
  }
  const db = await getD1Database(runtimeEnv);
  return new D1FoundingStore(db);
}
