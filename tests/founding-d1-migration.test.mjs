import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const CACHE_DIR = path.join(ROOT, ".wrangler", "test-build");

// Resolve esbuild and miniflare cleanly from pnpm store
const esbuild = require(
  path.join(
    ROOT,
    "node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild"
  )
);
const { Miniflare, convertV4MiniflareOptions } = require(
  path.join(
    ROOT,
    "node_modules/.pnpm/miniflare@5.20261217.1_@types+node@22.20.8/node_modules/miniflare"
  )
);

let mf;
let db;
let mod;

before(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // Bundle real TypeScript backend modules for Node test execution
  const bundleEntry = path.join(CACHE_DIR, "entry.ts");
  fs.writeFileSync(
    bundleEntry,
    `
    export * from "../../src/lib/countdown";
    export * from "../../src/lib/founding/contracts";
    export * from "../../src/lib/server/crypto";
    export * from "../../src/lib/server/env";
    export * from "../../src/lib/server/email";
    export * from "../../src/lib/server/turnstile";
    export * from "../../src/lib/server/storage/d1-store";
    `
  );

  const outBundle = path.join(CACHE_DIR, "backend.mjs");
  await esbuild.build({
    entryPoints: [bundleEntry],
    bundle: true,
    format: "esm",
    platform: "node",
    external: ["node:*", "worker-mailer"],
    tsconfig: path.join(ROOT, "tsconfig.json"),
    outfile: outBundle,
  });

  mod = await import(`file:///${outBundle.replaceAll("\\", "/")}`);

  // Start real Cloudflare Miniflare (workerd SQLite D1 engine)
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } };",
      d1Databases: { DB: "flyig-test-db" },
    })
  );

  db = await mf.getD1Database("DB");

  // Apply real versioned D1 SQLite migration
  const migrationSql = fs.readFileSync(
    path.join(ROOT, "d1/migrations/0001_founding_access.sql"),
    "utf8"
  );
  // Strip line comments then split statements cleanly for D1 exec/prepare
  const statements = migrationSql
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sql of statements) {
    await db.prepare(sql).run();
  }
});

after(async () => {
  if (mf) {
    await mf.dispose();
  }
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
});

const SECRETS = {
  otp: "11".repeat(32),
  code: "22".repeat(32),
  rl: "33".repeat(32),
  cookie: "44".repeat(32),
};

test("[REAL D1] Full OTP flow, hashed persistence, duplicate block & signed reservation cookie", async () => {
  const store = new mod.D1FoundingStore(db);
  const email = "real.d1.member@example.com";
  const nowMs = mod.TARGET_TIMESTAMP_MS - 3_600_000; // 1h before deadline

  const otp = mod.generateOtpCode();
  assert.match(otp, /^\d{6}$/);
  const otpHash = mod.hashOtp(email, otp, SECRETS.otp);

  const { registrationId, challengeId } =
    await store.upsertPendingRegistrationAndCreateOtp({
      existingRegistrationId: null,
      emailNormalized: email,
      emailDisplay: email,
      fullName: "Aarav Patel",
      occupation: null,
      phone: null,
      otpHash,
      expiresAtMs: nowMs + 600_000,
      maxAttempts: 5,
      requestedIpHash: mod.hashRateLimitKey("ip", "1.2.3.4", SECRETS.rl),
      nowMs,
    });

  // Ensure plaintext OTP is NOT stored in D1
  const storedChallenge = await db
    .prepare("SELECT code_hash FROM otp_challenges WHERE id = ?")
    .bind(challengeId)
    .first();
  assert.equal(storedChallenge.code_hash, otpHash);
  assert.notEqual(storedChallenge.code_hash, otp);

  const accessCode = mod.generateFoundingAccessCode();
  assert.match(accessCode, /^FLYIG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const accessCodeHash = mod.hashAccessCode(accessCode, SECRETS.code);

  const verified = await store.verifyFoundingOtp({
    emailNormalized: email,
    otpHash,
    accessCodeHash,
    accessCodeLast4: accessCode.slice(-4),
    deadlineMs: mod.TARGET_TIMESTAMP_MS,
    nowMs: nowMs + 5_000,
  });

  assert.equal(verified.resultCode, "VERIFIED");
  assert.equal(verified.registrationId, registrationId);
  assert.equal(verified.fullName, "Aarav Patel");

  // Duplicate registration check
  const existing = await store.findRegistrationByEmail(email);
  assert.equal(existing?.status, "verified");

  // Signed HttpOnly cookie verification + tamper rejection
  const signed = mod.signReservationCookie(registrationId, SECRETS.cookie);
  const parsedCookie = mod.verifyReservationCookie(signed, SECRETS.cookie);
  assert.equal(parsedCookie?.rid, registrationId);
  assert.equal(mod.verifyReservationCookie(`${signed}tamper`, SECRETS.cookie), null);
});

test("[REAL D1] Concurrent verifyFoundingOtp race allows strictly 1 verification", async () => {
  const store = new mod.D1FoundingStore(db);
  const email = "concurrent.verify@example.com";
  const nowMs = mod.TARGET_TIMESTAMP_MS - 3_600_000;
  const otp = "654321";
  const otpHash = mod.hashOtp(email, otp, SECRETS.otp);

  await store.upsertPendingRegistrationAndCreateOtp({
    existingRegistrationId: null,
    emailNormalized: email,
    emailDisplay: email,
    fullName: "Concurrent User",
    occupation: null,
    phone: null,
    otpHash,
    expiresAtMs: nowMs + 600_000,
    maxAttempts: 5,
    requestedIpHash: mod.hashRateLimitKey("ip", "5.6.7.8", SECRETS.rl),
    nowMs,
  });

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) => {
      const code = `FLYIG-RACE-000${idx}-AAAA`;
      return store.verifyFoundingOtp({
        emailNormalized: email,
        otpHash,
        accessCodeHash: mod.hashAccessCode(code, SECRETS.code),
        accessCodeLast4: "AAAA",
        deadlineMs: mod.TARGET_TIMESTAMP_MS,
        nowMs: nowMs + 1_000,
      });
    })
  );

  const winners = results.filter((r) => r.resultCode === "VERIFIED");
  const losers = results.filter(
    (r) => r.resultCode === "ALREADY_VERIFIED" || r.resultCode === "OTP_MISSING"
  );
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 4);
});

test("[REAL D1] OTP expiry, 5-attempt lockout, rate limits & server deadline enforcement", async () => {
  const store = new mod.D1FoundingStore(db);
  const email = "lockout.user@example.com";
  const nowMs = mod.TARGET_TIMESTAMP_MS - 3_600_000;
  const correctOtpHash = mod.hashOtp(email, "112233", SECRETS.otp);
  const wrongOtpHash = mod.hashOtp(email, "000000", SECRETS.otp);

  await store.upsertPendingRegistrationAndCreateOtp({
    existingRegistrationId: null,
    emailNormalized: email,
    emailDisplay: email,
    fullName: "Lockout User",
    occupation: null,
    phone: null,
    otpHash: correctOtpHash,
    expiresAtMs: nowMs + 600_000,
    maxAttempts: 5,
    requestedIpHash: mod.hashRateLimitKey("ip", "9.9.9.9", SECRETS.rl),
    nowMs,
  });

  // 4 invalid attempts -> OTP_INVALID with decreasing attemptsRemaining
  for (let expectedRem = 4; expectedRem >= 1; expectedRem -= 1) {
    const res = await store.verifyFoundingOtp({
      emailNormalized: email,
      otpHash: wrongOtpHash,
      accessCodeHash: mod.hashAccessCode("FLYIG-XXXX-YYYY-ZZZZ", SECRETS.code),
      accessCodeLast4: "ZZZZ",
      deadlineMs: mod.TARGET_TIMESTAMP_MS,
      nowMs: nowMs + 1_000,
    });
    assert.equal(res.resultCode, "OTP_INVALID");
    assert.equal(res.attemptsRemaining, expectedRem);
  }

  // 5th invalid attempt -> OTP_LOCKED
  const locked = await store.verifyFoundingOtp({
    emailNormalized: email,
    otpHash: wrongOtpHash,
    accessCodeHash: mod.hashAccessCode("FLYIG-XXXX-YYYY-ZZZZ", SECRETS.code),
    accessCodeLast4: "ZZZZ",
    deadlineMs: mod.TARGET_TIMESTAMP_MS,
    nowMs: nowMs + 2_000,
  });
  assert.equal(locked.resultCode, "OTP_LOCKED");

  // Re-issue challenge and test expiry after 10 minutes
  await store.upsertPendingRegistrationAndCreateOtp({
    existingRegistrationId: (await store.findRegistrationByEmail(email)).id,
    emailNormalized: email,
    emailDisplay: email,
    fullName: "Lockout User",
    occupation: null,
    phone: null,
    otpHash: correctOtpHash,
    expiresAtMs: nowMs + 600_000,
    maxAttempts: 5,
    requestedIpHash: mod.hashRateLimitKey("ip", "9.9.9.9", SECRETS.rl),
    nowMs,
  });

  const expired = await store.verifyFoundingOtp({
    emailNormalized: email,
    otpHash: correctOtpHash,
    accessCodeHash: mod.hashAccessCode("FLYIG-EXPD-0000-1111", SECRETS.code),
    accessCodeLast4: "1111",
    deadlineMs: mod.TARGET_TIMESTAMP_MS,
    nowMs: nowMs + 600_001,
  });
  assert.equal(expired.resultCode, "OTP_EXPIRED");

  // Server-side deadline enforcement (Jan 2, 2027 6:00 AM IST reached)
  const pastDeadline = await store.verifyFoundingOtp({
    emailNormalized: email,
    otpHash: correctOtpHash,
    accessCodeHash: mod.hashAccessCode("FLYIG-LATE-0000-1111", SECRETS.code),
    accessCodeLast4: "1111",
    deadlineMs: mod.TARGET_TIMESTAMP_MS,
    nowMs: mod.TARGET_TIMESTAMP_MS,
  });
  assert.equal(pastDeadline.resultCode, "DEADLINE_PASSED");

  // Sliding-window rate limit check
  const rlKey = mod.hashRateLimitKey("otp_request_email", email, SECRETS.rl);
  for (let i = 0; i < 3; i += 1) {
    const r = await store.checkAndRecordRateLimit({
      scope: "otp_request_email",
      keyHash: rlKey,
      limit: 3,
      windowSeconds: 900,
      nowMs: nowMs + i * 100,
    });
    assert.equal(r.allowed, true);
  }
  const blocked = await store.checkAndRecordRateLimit({
    scope: "otp_request_email",
    keyHash: rlKey,
    limit: 3,
    windowSeconds: 900,
    nowMs: nowMs + 400,
  });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);
});

test("[REAL D1] Redemption enforces same verified email and concurrent single-use atomicity", async () => {
  const store = new mod.D1FoundingStore(db);
  const email = "redeem.owner@example.com";
  const nowMs = mod.TARGET_TIMESTAMP_MS - 3_600_000;
  const otpHash = mod.hashOtp(email, "778899", SECRETS.otp);
  const accessCode = mod.generateFoundingAccessCode();
  const codeHash = mod.hashAccessCode(accessCode, SECRETS.code);

  await store.upsertPendingRegistrationAndCreateOtp({
    existingRegistrationId: null,
    emailNormalized: email,
    emailDisplay: email,
    fullName: "Redeem Owner",
    occupation: null,
    phone: null,
    otpHash,
    expiresAtMs: nowMs + 600_000,
    maxAttempts: 5,
    requestedIpHash: mod.hashRateLimitKey("ip", "4.4.4.4", SECRETS.rl),
    nowMs,
  });

  const verified = await store.verifyFoundingOtp({
    emailNormalized: email,
    otpHash,
    accessCodeHash: codeHash,
    accessCodeLast4: accessCode.slice(-4),
    deadlineMs: mod.TARGET_TIMESTAMP_MS,
    nowMs: nowMs + 1_000,
  });
  assert.equal(verified.resultCode, "VERIFIED");

  // Wrong verified email must fail with ACCOUNT_MISMATCH
  const mismatch = await store.redeemFoundingCode({
    accessCodeHash: codeHash,
    verifiedAccountId: "acct-attacker",
    verifiedEmailNormalized: "other@example.com",
    nowMs: nowMs + 5_000,
  });
  assert.equal(mismatch.resultCode, "ACCOUNT_MISMATCH");

  // Concurrent double-redemption race -> strictly 1 REDEEMED, 2 ALREADY_REDEEMED
  const raceResults = await Promise.all([
    store.redeemFoundingCode({
      accessCodeHash: codeHash,
      verifiedAccountId: "acct-owner",
      verifiedEmailNormalized: email,
      nowMs: nowMs + 6_000,
    }),
    store.redeemFoundingCode({
      accessCodeHash: codeHash,
      verifiedAccountId: "acct-owner",
      verifiedEmailNormalized: email,
      nowMs: nowMs + 6_001,
    }),
    store.redeemFoundingCode({
      accessCodeHash: codeHash,
      verifiedAccountId: "acct-owner",
      verifiedEmailNormalized: email,
      nowMs: nowMs + 6_002,
    }),
  ]);

  assert.equal(
    raceResults.filter((r) => r.resultCode === "REDEEMED").length,
    1
  );
  assert.equal(
    raceResults.filter((r) => r.resultCode === "ALREADY_REDEEMED").length,
    2
  );

  // Subsequent attempt also rejected
  const replay = await store.redeemFoundingCode({
    accessCodeHash: codeHash,
    verifiedAccountId: "acct-owner",
    verifiedEmailNormalized: email,
    nowMs: nowMs + 10_000,
  });
  assert.equal(replay.resultCode, "ALREADY_REDEEMED");
});

test("[MOCKED SMTP] Gmail worker-mailer port 465 TLS, HTML/text, error handling & socket close", async () => {
  const gmailConfig = mod.getEmailProviderConfig({
    EMAIL_PROVIDER: "gmail",
    GMAIL_USER: "founding@gmail.com",
    GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop",
    EMAIL_FROM: "Flyig <founding@gmail.com>",
    EMAIL_REPLY_TO: "support@flyig.com",
  });

  assert.equal(gmailConfig.provider, "gmail");
  assert.equal(gmailConfig.host, "smtp.gmail.com");
  assert.equal(gmailConfig.port, 465);
  assert.equal(gmailConfig.secure, true);

  // 1. Happy path: verifies HTML + text + close()
  let capturedConnectOpts;
  let capturedEmailOpts;
  let closeCalls = 0;

  const otpMsg = mod.buildOtpEmailContent({
    to: "user@example.com",
    fullName: "Aarav",
    otpCode: "123456",
    expiresMinutes: 10,
  });

  const sendResult = await mod.sendViaGmail(gmailConfig, otpMsg, async (opts) => {
    capturedConnectOpts = opts;
    return {
      async send(emailOpts) {
        capturedEmailOpts = emailOpts;
      },
      async close() {
        closeCalls += 1;
      },
    };
  });

  assert.equal(sendResult.provider, "gmail");
  assert.equal(capturedConnectOpts.host, "smtp.gmail.com");
  assert.equal(capturedConnectOpts.port, 465);
  assert.equal(capturedConnectOpts.secure, true);
  assert.equal(capturedConnectOpts.startTls, false);
  assert.equal(capturedConnectOpts.credentials.username, "founding@gmail.com");
  assert.equal(capturedConnectOpts.credentials.password, "abcd efgh ijkl mnop");
  assert.ok(capturedEmailOpts.html.includes("123456"));
  assert.ok(capturedEmailOpts.text.includes("123456"));
  assert.equal(capturedEmailOpts.reply.email, "support@flyig.com");
  assert.equal(closeCalls, 1);

  // 2. Connection failure -> throws, never reports success
  await assert.rejects(
    () =>
      mod.sendViaGmail(gmailConfig, otpMsg, async () => {
        throw new Error("ECONNREFUSED smtp.gmail.com:465");
      }),
    /Gmail SMTP error: ECONNREFUSED/
  );

  // 3. Authentication failure (535) -> redacts app password & closes socket
  let authFailClosed = false;
  await assert.rejects(
    () =>
      mod.sendViaGmail(gmailConfig, otpMsg, async () => ({
        async send() {
          throw new Error(
            "535-5.7.8 Username and Password not accepted for abcd efgh ijkl mnop"
          );
        },
        async close() {
          authFailClosed = true;
        },
      })),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes("abcd efgh ijkl mnop"));
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    }
  );
  assert.equal(authFailClosed, true);

  // 4. Missing Gmail secrets -> throws ConfigurationError
  assert.throws(
    () =>
      mod.getEmailProviderConfig({
        EMAIL_PROVIDER: "gmail",
        GMAIL_USER: "",
        GMAIL_APP_PASSWORD: "",
      }),
    /not configured/
  );

  // 5. Turnstile disabled by default; rejects missing token when enabled
  const disabledTurnstile = await mod.verifyTurnstileIfConfigured({
    token: undefined,
    runtimeEnv: {},
  });
  assert.equal(disabledTurnstile.verified, true);

  const enabledMissingToken = await mod.verifyTurnstileIfConfigured({
    token: "",
    runtimeEnv: { TURNSTILE_SECRET_KEY: "test-secret" },
  });
  assert.equal(enabledMissingToken.verified, false);

  // 6. Storage backend defaults safely to supabase until explicitly switched to d1
  assert.equal(mod.getStorageBackend({}), "supabase");
  assert.equal(mod.getStorageBackend({ STORAGE_BACKEND: "d1" }), "d1");
  assert.equal(mod.getStorageBackend({ STORAGE_BACKEND: "supabase" }), "supabase");
});
