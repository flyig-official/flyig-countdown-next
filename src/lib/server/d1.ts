import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ConfigurationError, type RuntimeEnvRecord } from "@/lib/server/env";

export async function getCloudflareRuntimeEnv(): Promise<RuntimeEnvRecord> {
  try {
    const ctx = await getCloudflareContext({ async: true });
    return ((ctx.env as unknown as RuntimeEnvRecord | undefined) ?? {});
  } catch {
    return {};
  }
}

export async function getD1Database(
  runtimeEnv?: RuntimeEnvRecord
): Promise<D1Database> {
  const env = runtimeEnv ?? (await getCloudflareRuntimeEnv());
  const db = env.DB as D1Database | undefined;
  if (!db) {
    throw new ConfigurationError(
      "Cloudflare D1 binding DB is not configured in this runtime."
    );
  }
  return db;
}
