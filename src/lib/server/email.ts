import { FOUNDING_BENEFITS } from "@/lib/founding/contracts";
import {
  getEmailProviderConfig,
  type AppsScriptEmailProviderConfig,
  type ResendEmailProviderConfig,
} from "@/lib/server/env";

export interface EmailSendResult {
  readonly provider: "resend" | "appsscript";
  readonly messageId?: string;
}

interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeRemoteError(
  raw: string,
  secretsToRedact: readonly string[] = []
): string {
  let cleaned = raw;
  for (const secret of secretsToRedact) {
    if (secret.length > 0) {
      cleaned = cleaned.replaceAll(secret, "[REDACTED]");
    }
  }
  return cleaned.replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Workers-native HTTP email delivery via Google Apps Script Web App (pure standard fetch).
 * Confirms delivery strictly when HTTP status is 2xx AND JSON body contains `ok: true`.
 */
async function sendViaAppsScript(
  config: AppsScriptEmailProviderConfig,
  message: EmailMessage
): Promise<EmailSendResult> {
  const payload: Record<string, unknown> = {
    secret: config.secret,
    to: message.to,
    subject: message.subject,
    html: message.html,
    text: message.text,
  };
  if (config.from) {
    payload.from = config.from;
  }
  if (config.replyTo) {
    payload.replyTo = config.replyTo;
  }

  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const reason =
      err instanceof Error
        ? sanitizeRemoteError(err.message, [config.secret, config.url])
        : "network error";
    throw new Error(`Apps Script delivery request failed: ${reason}`);
  }

  const rawBody = await response.text().catch(() => "");
  const redactList = [config.secret, config.url];

  if (!response.ok) {
    const snippet = sanitizeRemoteError(rawBody, redactList);
    throw new Error(
      snippet
        ? `Apps Script delivery failed (${response.status}): ${snippet}`
        : `Apps Script delivery failed (${response.status}).`
    );
  }

  if (!rawBody.trim()) {
    throw new Error(
      "Apps Script delivery failed: empty response (expected ok: true)."
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw new Error(
      "Apps Script delivery failed: invalid non-JSON response (expected ok: true)."
    );
  }

  if (
    typeof data !== "object" ||
    data === null ||
    !("ok" in data) ||
    (data as { ok?: unknown }).ok !== true
  ) {
    const remoteError =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof (data as { error?: unknown }).error === "string"
        ? sanitizeRemoteError((data as { error: string }).error, redactList)
        : "";
    throw new Error(
      remoteError
        ? `Apps Script delivery rejected: ${remoteError}`
        : "Apps Script delivery failed: response did not confirm ok: true."
    );
  }

  const record = data as { messageId?: unknown; id?: unknown };
  const messageId =
    typeof record.messageId === "string" && record.messageId.trim().length > 0
      ? record.messageId.trim()
      : typeof record.id === "string" && record.id.trim().length > 0
        ? record.id.trim()
        : undefined;

  return messageId
    ? { provider: "appsscript", messageId }
    : { provider: "appsscript" };
}

/**
 * Workers-native HTTP email delivery via Resend REST API (pure standard fetch).
 * Zero Node.js TCP/TLS socket dependencies — runs identically on Node.js and Cloudflare Workers.
 */
async function sendViaResend(
  config: ResendEmailProviderConfig,
  message: EmailMessage
): Promise<EmailSendResult> {
  const payload: Record<string, unknown> = {
    from: config.from,
    to: [message.to],
    subject: message.subject,
    html: message.html,
    text: message.text,
  };
  if (config.replyTo) {
    payload.reply_to = config.replyTo;
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Resend delivery failed (${response.status}): ${sanitizeRemoteError(errText, [config.apiKey])}`
    );
  }

  const data = (await response.json().catch(() => null)) as { id?: string } | null;
  return data?.id
    ? { provider: "resend", messageId: data.id }
    : { provider: "resend" };
}

async function dispatchEmail(message: EmailMessage): Promise<EmailSendResult> {
  const config = getEmailProviderConfig();
  switch (config.provider) {
    case "appsscript":
      return sendViaAppsScript(config, message);
    case "resend":
      return sendViaResend(config, message);
  }
}

export async function sendOtpEmail(params: {
  to: string;
  fullName: string;
  otpCode: string;
  expiresMinutes: number;
}): Promise<EmailSendResult> {
  const safeName = escapeHtml(params.fullName);
  const safeCode = escapeHtml(params.otpCode);

  const subject = `${params.otpCode} — Your Flyig verification code`;
  const text = [
    `Hi ${params.fullName},`,
    "",
    `Your Flyig Founding Access verification code is: ${params.otpCode}`,
    "",
    `This code expires in ${params.expiresMinutes} minutes and can be used once.`,
    "If you did not request this code, you can safely ignore this email.",
    "",
    "— Flyig",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#f2f8fe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#05070a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e1ecf7;border-radius:24px;overflow:hidden;">
      <tr>
        <td style="padding:32px 32px 28px;">
          <p style="margin:0 0 24px;font-size:15px;font-weight:600;letter-spacing:-0.02em;color:#05070a;">Flyig</p>
          <h1 style="margin:0 0 12px;font-size:20px;font-weight:500;letter-spacing:-0.02em;color:#05070a;">Verify your email</h1>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.55;color:#3d4c5e;">Hi ${safeName}, enter the single-use code below to complete your Founding Access reservation before the countdown reaches zero.</p>
          <div style="margin:0 0 24px;padding:18px 20px;background:#f2f8fe;border:1px solid #d8e8f8;border-radius:16px;text-align:center;font-size:32px;font-weight:600;letter-spacing:0.24em;color:#05070a;font-variant-numeric:tabular-nums;">${safeCode}</div>
          <p style="margin:0;font-size:12px;line-height:1.5;color:#62748a;">Expires in ${params.expiresMinutes} minutes. If you didn’t request this email, no action is needed.</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return dispatchEmail({ to: params.to, subject, html, text });
}

export async function sendFoundingConfirmationEmail(params: {
  to: string;
  fullName: string;
  accessCode: string;
}): Promise<EmailSendResult> {
  const safeName = escapeHtml(params.fullName);
  const safeCode = escapeHtml(params.accessCode);
  const safeBenefits = FOUNDING_BENEFITS.map(
    (item) => `<li style="margin:0 0 6px;">${escapeHtml(item)}</li>`
  ).join("");

  const subject = "Welcome, Founding Member — Your Flyig Access Code";
  const text = [
    `Welcome, ${params.fullName}.`,
    "",
    "Your email has been verified before zero. Your Flyig Founding Member status is reserved.",
    "",
    `Your single-use Founding Access Code: ${params.accessCode}`,
    "",
    "Benefit Terms:",
    ...FOUNDING_BENEFITS.map((b) => `- ${b}`),
    "",
    "Keep this code safe. It can only be redeemed once using this verified email address.",
    "",
    "— Flyig",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#f2f8fe;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#05070a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:500px;margin:0 auto;background:#ffffff;border:1px solid #e1ecf7;border-radius:24px;overflow:hidden;">
      <tr>
        <td style="padding:32px 32px 28px;">
          <p style="margin:0 0 20px;font-size:15px;font-weight:600;letter-spacing:-0.02em;color:#05070a;">Flyig</p>
          <span style="display:inline-block;padding:5px 12px;border-radius:999px;background:#edf5fd;border:1px solid #d5e6f8;font-size:11px;font-weight:600;letter-spacing:0.04em;color:#1e3650;margin-bottom:16px;">Founding Member</span>
          <h1 style="margin:0 0 10px;font-size:22px;font-weight:500;letter-spacing:-0.02em;color:#05070a;">Access Reserved, ${safeName}.</h1>
          <p style="margin:0 0 22px;font-size:14px;line-height:1.55;color:#3d4c5e;">You verified before zero. Here is your unique, single-use Founding Access Code linked exclusively to your verified email.</p>
          <div style="margin:0 0 22px;padding:18px 20px;background:#f2f8fe;border:1px solid #d5e6f8;border-radius:16px;text-align:center;font-size:20px;font-weight:600;letter-spacing:0.08em;color:#05070a;font-variant-numeric:tabular-nums;">${safeCode}</div>
          <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#27384d;">Founding Benefit Terms</p>
          <ul style="margin:0 0 18px;padding-left:18px;font-size:12px;line-height:1.55;color:#4f6175;">${safeBenefits}</ul>
          <p style="margin:0;font-size:12px;line-height:1.5;color:#62748a;">Redemption is permitted only through this same verified account.</p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return dispatchEmail({ to: params.to, subject, html, text });
}
