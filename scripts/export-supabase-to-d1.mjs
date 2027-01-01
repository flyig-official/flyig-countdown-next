#!/usr/bin/env node
/**
 * Read-only migration helper: exports existing Supabase Founding registrations
 * and redemption records into an idempotent D1 SQL seed file (`INSERT OR IGNORE`).
 *
 * NEVER modifies or deletes any data in Supabase.
 *
 * Usage (PowerShell):
 *   $env:SUPABASE_URL="https://xxx.supabase.co"
 *   $env:SUPABASE_SERVICE_ROLE_KEY="..."
 *   node scripts/export-supabase-to-d1.mjs > d1-seed-from-supabase.sql
 *   pnpm exec wrangler d1 execute flyig-db --remote --file=d1-seed-from-supabase.sql
 */

import { createClient } from "@supabase/supabase-js";

function sqlStr(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlInt(value) {
  return value ? "1" : "0";
}

function toIso(value, fallbackIso) {
  if (!value) return fallbackIso;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallbackIso : parsed.toISOString();
}

const url = process.env.SUPABASE_URL?.trim();
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!url || !key) {
  console.error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables."
  );
  process.exit(1);
}

const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const includePending = process.argv.includes("--include-pending");

let regQuery = supabase
  .from("founding_registrations")
  .select("*")
  .order("created_at", { ascending: true });

if (!includePending) {
  regQuery = regQuery.in("status", ["verified", "redeemed"]);
}

const { data: registrations, error: regError } = await regQuery;

if (regError) {
  console.error("Failed to read founding_registrations:", regError.message);
  process.exit(1);
}

const { data: redemptions, error: redError } = await supabase
  .from("founding_redemptions")
  .select("*")
  .order("redeemed_at", { ascending: true });

if (redError) {
  console.error("Failed to read founding_redemptions:", redError.message);
  process.exit(1);
}

const nowIso = new Date().toISOString();
const lines = [
  "-- Idempotent read-only export from Supabase to Cloudflare D1",
  `-- Exported at: ${nowIso}`,
  `-- Registrations: ${(registrations ?? []).length}, Redemptions: ${(redemptions ?? []).length}`,
  "BEGIN TRANSACTION;",
];

for (const row of registrations ?? []) {
  const createdAt = toIso(row.created_at, nowIso);
  const updatedAt = toIso(row.updated_at, createdAt);
  lines.push(
    `INSERT OR IGNORE INTO founding_registrations (` +
      `id, email_normalized, email_display, full_name, occupation, phone, ` +
      `status, verified_at, deadline_eligible, benefit_terms_version, ` +
      `access_code_hash, access_code_last4, access_code_issued_at, ` +
      `email_delivery_status, email_delivery_provider, email_delivery_error, ` +
      `email_sent_at, created_at, updated_at` +
      `) VALUES (` +
      `${sqlStr(row.id)}, ${sqlStr(row.email_normalized)}, ${sqlStr(row.email_display)}, ` +
      `${sqlStr(row.full_name)}, ${sqlStr(row.occupation)}, ${sqlStr(row.phone)}, ` +
      `${sqlStr(row.status)}, ${sqlStr(row.verified_at ? toIso(row.verified_at, createdAt) : null)}, ` +
      `${sqlInt(row.deadline_eligible)}, ${sqlStr(row.benefit_terms_version ?? "v1-founding-fair-use")}, ` +
      `${sqlStr(row.access_code_hash)}, ${sqlStr(row.access_code_last4)}, ` +
      `${sqlStr(row.access_code_issued_at ? toIso(row.access_code_issued_at, createdAt) : null)}, ` +
      `${sqlStr(row.email_delivery_status ?? "not_sent")}, ${sqlStr(row.email_delivery_provider)}, ` +
      `${sqlStr(row.email_delivery_error)}, ${sqlStr(row.email_sent_at ? toIso(row.email_sent_at, createdAt) : null)}, ` +
      `${sqlStr(createdAt)}, ${sqlStr(updatedAt)});`
  );
}

for (const row of redemptions ?? []) {
  const metadataStr =
    typeof row.metadata === "string"
      ? row.metadata
      : JSON.stringify(row.metadata ?? {});
  lines.push(
    `INSERT OR IGNORE INTO founding_redemptions (` +
      `id, registration_id, verified_account_id, verified_email_normalized, redeemed_at, metadata` +
      `) VALUES (` +
      `${sqlStr(row.id)}, ${sqlStr(row.registration_id)}, ${sqlStr(row.verified_account_id)}, ` +
      `${sqlStr(row.verified_email_normalized)}, ${sqlStr(toIso(row.redeemed_at, nowIso))}, ` +
      `${sqlStr(metadataStr)});`
  );
}

lines.push("COMMIT;");
process.stdout.write(lines.join("\n") + "\n");
