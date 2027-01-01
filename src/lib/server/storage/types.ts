export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export type RegistrationStatus = "pending" | "verified" | "redeemed";

export interface ExistingRegistrationRecord {
  readonly id: string;
  readonly status: RegistrationStatus;
}

export type VerifyOtpResult =
  | {
      readonly resultCode: "VERIFIED";
      readonly registrationId: string;
      readonly fullName: string;
      readonly emailDisplay: string;
      readonly attemptsRemaining: 0;
    }
  | {
      readonly resultCode:
        | "DEADLINE_PASSED"
        | "NOT_FOUND"
        | "ALREADY_VERIFIED"
        | "OTP_MISSING"
        | "OTP_EXPIRED"
        | "OTP_LOCKED"
        | "OTP_INVALID";
      readonly registrationId: string | null;
      readonly fullName: string | null;
      readonly emailDisplay: string | null;
      readonly attemptsRemaining: number;
    };

export type RedeemCodeResult =
  | {
      readonly resultCode: "REDEEMED";
      readonly registrationId: string;
      readonly redeemedAt: string;
    }
  | {
      readonly resultCode:
        | "CODE_NOT_FOUND"
        | "ACCOUNT_MISMATCH"
        | "NOT_ELIGIBLE"
        | "ALREADY_REDEEMED"
        | "NOT_VERIFIED";
      readonly registrationId: string | null;
      readonly redeemedAt: null;
    };

export interface FoundingStore {
  checkAndRecordRateLimit(params: {
    readonly scope: string;
    readonly keyHash: string;
    readonly limit: number;
    readonly windowSeconds: number;
    readonly nowMs?: number;
  }): Promise<RateLimitCheckResult>;

  findRegistrationByEmail(
    emailNormalized: string
  ): Promise<ExistingRegistrationRecord | null>;

  getLatestChallengeCreatedAtMs(emailNormalized: string): Promise<number | null>;

  upsertPendingRegistrationAndCreateOtp(params: {
    readonly existingRegistrationId: string | null;
    readonly emailNormalized: string;
    readonly emailDisplay: string;
    readonly fullName: string;
    readonly occupation: string | null;
    readonly phone: string | null;
    readonly otpHash: string;
    readonly expiresAtMs: number;
    readonly maxAttempts: number;
    readonly requestedIpHash: string;
    readonly nowMs?: number;
  }): Promise<{ readonly registrationId: string; readonly challengeId: string }>;

  consumeOtpChallenge(challengeId: string, nowMs?: number): Promise<void>;

  verifyFoundingOtp(params: {
    readonly emailNormalized: string;
    readonly otpHash: string;
    readonly accessCodeHash: string;
    readonly accessCodeLast4: string;
    readonly deadlineMs: number;
    readonly nowMs?: number;
  }): Promise<VerifyOtpResult>;

  updateEmailDeliveryStatus(params: {
    readonly registrationId: string;
    readonly status: "sent" | "failed";
    readonly provider?: string;
    readonly error?: string | null;
    readonly sentAtIso?: string | null;
  }): Promise<void>;

  redeemFoundingCode(params: {
    readonly accessCodeHash: string;
    readonly verifiedAccountId: string;
    readonly verifiedEmailNormalized: string;
    readonly metadata?: Record<string, unknown>;
    readonly nowMs?: number;
  }): Promise<RedeemCodeResult>;
}
