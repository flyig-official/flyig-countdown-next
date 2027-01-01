import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const CACHE_DIR = path.join(ROOT, ".wrangler", "test-build-py-proxy");

const esbuild = require(
  path.join(ROOT, "node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild")
);

let mod;

before(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const entry = path.join(CACHE_DIR, "entry.ts");
  fs.writeFileSync(
    entry,
    `
    export * from "../../src/lib/founding/contracts";
    export * from "../../src/lib/server/crypto";
    export * from "../../src/lib/server/env";
    export * from "../../src/lib/server/python-proxy";
    `
  );
  const outfile = path.join(CACHE_DIR, "proxy.cjs");
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["node:*", "@opennextjs/cloudflare", "next", "next/*"],
    tsconfig: path.join(ROOT, "tsconfig.json"),
    outfile,
  });
  mod = require(outfile);
});

after(() => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
});

test("Python backend & reservation cookie enforce strong 32+ char secrets in production", () => {
  assert.throws(() => mod.getPythonBackendConfig({}), /PYTHON_BACKEND_URL/);
  assert.throws(
    () => mod.getPythonBackendConfig({ PYTHON_BACKEND_URL: "ftp://bad.example" }),
    /http or https/
  );
  assert.throws(
    () =>
      mod.getPythonBackendConfig({
        ENVIRONMENT: "production",
        PYTHON_BACKEND_URL: "https://api.flyig.example",
        PYTHON_API_KEY: "too-short",
      }),
    /PYTHON_API_KEY/
  );
  assert.throws(
    () =>
      mod.getReservationCookieSecret({
        ENVIRONMENT: "production",
        RESERVATION_COOKIE_SECRET: "weak",
      }),
    /RESERVATION_COOKIE_SECRET/
  );

  const strongKey = "k".repeat(32);
  const cfg = mod.getPythonBackendConfig({
    ENVIRONMENT: "production",
    PYTHON_BACKEND_URL: "https://api.flyig.example///",
    PYTHON_API_KEY: strongKey,
  });
  assert.equal(cfg.baseUrl, "https://api.flyig.example");
  assert.equal(cfg.apiKey, strongKey);
  assert.equal(
    mod.getReservationCookieSecret({
      ENVIRONMENT: "production",
      RESERVATION_COOKIE_SECRET: "s".repeat(32),
    }),
    "s".repeat(32)
  );
});

test("callPythonBackend forwards X-API-Key and preserves upstream success & error JSON", async () => {
  const originalFetch = globalThis.fetch;
  try {
    let seenUrl = "";
    let seenKey = "";
    globalThis.fetch = async (url, init) => {
      seenUrl = String(url);
      seenKey = init.headers["X-API-Key"];
      return new Response(
        JSON.stringify({
          ok: true,
          email: "user@example.com",
          expiresInSeconds: 600,
          resendCooldownSeconds: 60,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const okRes = await mod.callPythonBackend(
      "/otp/request",
      { fullName: "Aarav", email: "user@example.com" },
      {
        ENVIRONMENT: "production",
        PYTHON_BACKEND_URL: "https://py.flyig.test",
        PYTHON_API_KEY: "m".repeat(32),
      }
    );
    assert.equal(seenUrl, "https://py.flyig.test/otp/request");
    assert.equal(seenKey, "m".repeat(32));
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data.expiresInSeconds, 600);

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "RESEND_COOLDOWN",
            message: "Wait 45s",
            details: { retryAfterSeconds: 45 },
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );

    const errRes = await mod.callPythonBackend(
      "/otp/request",
      { fullName: "Aarav", email: "user@example.com" },
      {
        ENVIRONMENT: "development",
        PYTHON_BACKEND_URL: "https://py.flyig.test",
      }
    );
    assert.equal(errRes.ok, false);
    assert.equal(errRes.response.status, 429);
    const body = await errRes.response.json();
    assert.equal(body.error.code, "RESEND_COOLDOWN");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Signed reservation cookie verifies valid tokens and rejects tampering", () => {
  const secret = "ab".repeat(32);
  const cookie = mod.signReservationCookie("reg_123", secret);
  const decoded = mod.verifyReservationCookie(cookie, secret);
  assert.equal(decoded?.rid, "reg_123");
  assert.equal(mod.verifyReservationCookie(`${cookie}x`, secret), null);
});
