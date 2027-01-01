import { z } from "zod";

export const OTP_LENGTH = 6;
export const OTP_TTL_SECONDS = 600; // 10 minutes
export const OTP_RESEND_COOLDOWN_SECONDS = 60; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;

export const BENEFIT_TERMS_VERSION = "v1-founding-fair-use";
export const BENEFIT_TERMS_SHORT =
  "Lifetime core platform access for verified pre-zero members. AI usage is subject to a defined monthly fair-use allowance—not unlimited AI usage.";

export const FOUNDING_BENEFITS = [
  "Lifetime access to Flyig core workspace features at no recurring base fee.",
  "Monthly AI usage allowance under published fair-use limits (not unlimited AI usage).",
  "Single-use, non-transferable Founding Access Code redeemable only by your verified email.",
  "Verification must complete before January 3, 2027, 12:00 AM IST.",
] as const;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const RequestOtpSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Please enter your full name.")
    .max(100, "Full name must be under 100 characters."),
  email: z
    .string()
    .trim()
    .min(5, "Please enter a valid email address.")
    .max(254, "Email address is too long.")
    .email("Please enter a valid email address.")
    .transform((v) => v.toLowerCase()),
});

export type RequestOtpInput = z.infer<typeof RequestOtpSchema>;

export const VerifyOtpSchema = z.object({
  email: z
    .string()
    .trim()
    .email("Please enter a valid email address.")
    .max(254)
    .transform((v) => v.toLowerCase()),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Enter the 6-digit verification code from your email."),
});

export type VerifyOtpInput = z.infer<typeof VerifyOtpSchema>;

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface FoundingStatusResponse {
  readonly isOpen: boolean;
  readonly serverTimeMs: number;
  readonly targetMs: number;
  readonly isReserved: boolean;
}

export interface RequestOtpSuccessResponse {
  readonly ok: true;
  readonly email: string;
  readonly expiresInSeconds: number;
  readonly resendCooldownSeconds: number;
}

export interface VerifyOtpSuccessResponse {
  readonly ok: true;
  readonly member: {
    readonly fullName: string;
    readonly email: string;
    readonly status: "FOUNDING_MEMBER";
    readonly accessCode: string;
    readonly benefitTermsVersion: string;
    readonly benefitsSummary: string;
    readonly verifiedAt: string;
    readonly emailDelivery: {
      readonly status: "sent" | "failed";
      readonly error?: string;
    };
  };
}
