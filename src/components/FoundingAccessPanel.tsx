"use client";

import gsap from "gsap";
import {
  ArrowLeft,
  Check,
  Copy,
  CornerDownLeft,
  Loader2,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  BENEFIT_TERMS_SHORT,
  OTP_LENGTH,
  type ApiErrorBody,
  type RequestOtpSuccessResponse,
  type VerifyOtpSuccessResponse,
} from "@/lib/founding/contracts";

const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      size?: "invisible" | "normal" | "compact";
      callback?: (token: string) => void;
      "error-callback"?: () => void;
      "expired-callback"?: () => void;
    }
  ) => string;
  execute: (widgetId?: string) => void;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

type FlowStep = "name" | "email" | "otp" | "confirmed";

interface FoundingAccessPanelProps {
  readonly isOpen: boolean;
  readonly isExpired: boolean;
  readonly introDelayMs?: number;
  readonly onStepChange?: (step: FlowStep) => void;
  readonly onClose: () => void;
  readonly onReserved: () => void;
}

function formatMmSs(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export type { FlowStep };
export function FoundingAccessPanel({
  isOpen,
  isExpired,
  introDelayMs = 0,
  onStepChange,
  onClose,
  onReserved,
}: FoundingAccessPanelProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const otpRefs = useRef<(HTMLInputElement | null)[]>([]);
  const introDelayRef = useRef(introDelayMs);
  introDelayRef.current = introDelayMs;
  const turnstileHostRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const turnstileResolverRef = useRef<((token: string | undefined) => void) | null>(
    null
  );

  const [step, setStep] = useState<FlowStep>("name");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [otpDigits, setOtpDigits] = useState<string[]>(() =>
    Array.from({ length: OTP_LENGTH }, () => "")
  );
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const [resendAvailableAtMs, setResendAvailableAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [verifiedMember, setVerifiedMember] = useState<
    VerifyOtpSuccessResponse["member"] | null
  >(null);
  const [copied, setCopied] = useState(false);

  // Optional invisible Cloudflare Turnstile setup (only loads when site key is configured)
  useEffect(() => {
    if (!isOpen || !TURNSTILE_SITE_KEY) return;
    let cancelled = false;

    const mountWidget = () => {
      if (cancelled || !turnstileHostRef.current || turnstileWidgetIdRef.current) {
        return;
      }
      const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
      if (!api) return;

      turnstileWidgetIdRef.current = api.render(turnstileHostRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        size: "invisible",
        callback: (token: string) => {
          const resolve = turnstileResolverRef.current;
          turnstileResolverRef.current = null;
          resolve?.(token);
        },
        "error-callback": () => {
          const resolve = turnstileResolverRef.current;
          turnstileResolverRef.current = null;
          resolve?.(undefined);
        },
        "expired-callback": () => {
          const resolve = turnstileResolverRef.current;
          turnstileResolverRef.current = null;
          resolve?.(undefined);
        },
      });
    };

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[data-flyig-turnstile="true"]'
    );
    if ((window as unknown as { turnstile?: TurnstileApi }).turnstile) {
      mountWidget();
    } else if (!existingScript) {
      const script = document.createElement("script");
      script.src =
        "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.dataset.flyigTurnstile = "true";
      script.addEventListener("load", mountWidget);
      document.head.appendChild(script);
    } else {
      existingScript.addEventListener("load", mountWidget);
    }

    return () => {
      cancelled = true;
      const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
      if (api && turnstileWidgetIdRef.current) {
        api.remove(turnstileWidgetIdRef.current);
        turnstileWidgetIdRef.current = null;
      }
      turnstileResolverRef.current = null;
    };
  }, [isOpen]);

  const acquireTurnstileToken = useCallback(async (): Promise<string | undefined> => {
    if (!TURNSTILE_SITE_KEY) return undefined;
    const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
    const widgetId = turnstileWidgetIdRef.current;
    if (!api || !widgetId) return undefined;

    return new Promise<string | undefined>((resolve) => {
      const timer = window.setTimeout(() => {
        if (turnstileResolverRef.current === finish) {
          turnstileResolverRef.current = null;
        }
        resolve(undefined);
      }, 6_000);

      const finish = (token: string | undefined) => {
        window.clearTimeout(timer);
        resolve(token);
      };

      turnstileResolverRef.current = finish;
      try {
        api.reset(widgetId);
        api.execute(widgetId);
      } catch {
        window.clearTimeout(timer);
        turnstileResolverRef.current = null;
        resolve(undefined);
      }
    });
  }, []);

  // Live 1s timer only while on OTP step
  useEffect(() => {
    if (!isOpen || step !== "otp") return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isOpen, step]);

  // Reset cleanly whenever reopened
  useEffect(() => {
    if (!isOpen) {
      setError(null);
      if (step !== "confirmed") {
        setStep("name");
      }
    }
  }, [isOpen, step]);

  // Notify parent whenever step changes (drives the timed launch intro note)
  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);

  // Smooth frameless step entrance (1s delayed on initial Name step so launch note leads)
  useEffect(() => {
    if (!isOpen) return;
    const el = stageRef.current;
    if (!el) return;

    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    const delaySeconds =
      step === "name" && !prefersReduced ? introDelayRef.current / 1000 : 0;

    const ctx = gsap.context(() => {
      if (prefersReduced) {
        gsap.set(el, { opacity: 1, y: 0, filter: "blur(0px)" });
      } else {
        gsap.fromTo(
          el,
          { opacity: 0, y: 22, filter: "blur(6px)" },
          {
            opacity: 1,
            y: 0,
            filter: "blur(0px)",
            duration: 0.56,
            delay: delaySeconds,
            ease: "expo.out",
            clearProps: "filter",
          }
        );
      }
    }, stageRef);

    const focusTimer = window.setTimeout(
      () => {
        if (step === "name") nameInputRef.current?.focus();
        if (step === "email") emailInputRef.current?.focus();
        if (step === "otp") otpRefs.current[0]?.focus();
      },
      delaySeconds * 1000 + 260
    );

    return () => {
      window.clearTimeout(focusTimer);
      ctx.revert();
    };
  }, [step, isOpen]);

  // Escape closes cleanly back to centered countdown
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const animateToStep = useCallback((nextStep: FlowStep) => {
    const el = stageRef.current;
    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    if (!el || prefersReduced) {
      setStep(nextStep);
      return;
    }

    gsap.to(el, {
      opacity: 0,
      y: -20,
      filter: "blur(6px)",
      duration: 0.24,
      ease: "power2.in",
      onComplete: () => setStep(nextStep),
    });
  }, []);

  const expiresRemainingSeconds = expiresAtMs
    ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000))
    : 0;
  const resendRemainingSeconds = resendAvailableAtMs
    ? Math.max(0, Math.ceil((resendAvailableAtMs - nowMs) / 1000))
    : 0;

  // Step 1: Name -> Enter -> Email
  const handleNameSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    const trimmed = fullName.trim();
    if (trimmed.length < 2) {
      setError("Please enter your name to continue.");
      nameInputRef.current?.focus();
      return;
    }
    if (trimmed.length > 100) {
      setError("Name must be under 100 characters.");
      return;
    }
    setFullName(trimmed);
    animateToStep("email");
  };

  // Step 2: Email -> Enter -> real OTP email request -> Step 3
  const requestOtp = useCallback(
    async (isResend: boolean): Promise<void> => {
      setError(null);
      const cleanEmail = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        setError("Please enter a valid email address.");
        emailInputRef.current?.focus();
        return;
      }

      setSubmitting(true);
      try {
        const turnstileToken = await acquireTurnstileToken();
        const res = await fetch("/api/founding/request-otp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fullName: fullName.trim(),
            email: cleanEmail,
            ...(turnstileToken ? { turnstileToken } : {}),
          }),
        });

        const payload = (await res.json().catch(() => null)) as
          | RequestOtpSuccessResponse
          | ApiErrorBody
          | null;

        if (!res.ok || !payload || "error" in payload) {
          const message =
            payload && "error" in payload
              ? payload.error.message
              : "Could not send verification code. Please try again.";
          const details =
            payload && "error" in payload ? payload.error.details : undefined;

          if (
            details &&
            typeof details === "object" &&
            "retryAfterSeconds" in details &&
            typeof details.retryAfterSeconds === "number"
          ) {
            setResendAvailableAtMs(Date.now() + details.retryAfterSeconds * 1000);
          }

          setError(message);
          return;
        }

        const now = Date.now();
        setEmail(payload.email);
        setExpiresAtMs(now + payload.expiresInSeconds * 1000);
        setResendAvailableAtMs(now + payload.resendCooldownSeconds * 1000);
        setNowMs(now);
        setOtpDigits(Array.from({ length: OTP_LENGTH }, () => ""));

        if (!isResend) {
          animateToStep("otp");
        } else {
          otpRefs.current[0]?.focus();
        }
      } catch {
        setError("Network error while sending code. Please check your connection.");
      } finally {
        setSubmitting(false);
      }
    },
    [acquireTurnstileToken, animateToStep, email, fullName]
  );

  const handleEmailSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void requestOtp(false);
  };

  // Step 3: OTP verification -> Final button
  const handleVerifySubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const code = otpDigits.join("");
    if (code.length !== OTP_LENGTH) {
      setError("Enter all 6 digits from your email.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/founding/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase(), code }),
      });

      const payload = (await res.json().catch(() => null)) as
        | VerifyOtpSuccessResponse
        | ApiErrorBody
        | null;

      if (!res.ok || !payload || "error" in payload) {
        setError(
          payload && "error" in payload
            ? payload.error.message
            : "Verification failed. Please try again."
        );
        return;
      }

      setVerifiedMember(payload.member);
      onReserved();
      animateToStep("confirmed");
    } catch {
      setError("Network error during verification. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOtpChange = (index: number, rawValue: string) => {
    const cleaned = rawValue.replace(/\D/g, "");
    if (!cleaned) {
      setOtpDigits((prev) => {
        const next = [...prev];
        next[index] = "";
        return next;
      });
      return;
    }

    const digit = cleaned.slice(-1);
    setOtpDigits((prev) => {
      const next = [...prev];
      next[index] = digit;
      return next;
    });

    if (index < OTP_LENGTH - 1) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace" && !otpDigits[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      otpRefs.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index < OTP_LENGTH - 1) {
      event.preventDefault();
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData
      .getData("text")
      .replace(/\D/g, "")
      .slice(0, OTP_LENGTH);
    if (!text) return;
    event.preventDefault();
    setOtpDigits(Array.from({ length: OTP_LENGTH }, (_, i) => text[i] ?? ""));
    otpRefs.current[Math.min(text.length, OTP_LENGTH - 1)]?.focus();
  };

  const handleCopyCode = async () => {
    if (!verifiedMember) return;
    try {
      await navigator.clipboard.writeText(verifiedMember.accessCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="Claim Founding Access"
      aria-hidden={!isOpen}
      className="relative w-full max-w-[440px] px-2 text-[#05070a]"
    >
        <div ref={stageRef}>
          {TURNSTILE_SITE_KEY && (
            <div ref={turnstileHostRef} className="sr-only" aria-hidden="true" />
          )}
          {step === "name" && (
            <form onSubmit={handleNameSubmit} noValidate className="space-y-5">
              <p className="text-[clamp(1.6rem,2.6vw,2.2rem)] font-medium leading-[1.15] tracking-[-0.025em] text-[#05070a]">
                What’s your name?
              </p>

              <div className="space-y-3">
                <input
                  ref={nameInputRef}
                  id="founding-full-name"
                  name="fullName"
                  type="text"
                  autoComplete="name"
                  required
                  disabled={isExpired}
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="Type your full name"
                  className="frameless-input w-full rounded-none bg-transparent pb-3 text-[clamp(1.1rem,1.65vw,1.38rem)] font-medium tracking-[-0.015em] text-[#05070a] placeholder:text-[#7c90a6] focus:outline-none disabled:opacity-50"
                />

                {error && (
                  <p role="alert" className="text-[12.5px] text-[#9b2c2c]">
                    {error}
                  </p>
                )}

                {isExpired && (
                  <p role="alert" className="text-[12.5px] text-[#9b2c2c]">
                    The Founding Access window closed at zero.
                  </p>
                )}

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="submit"
                    disabled={isExpired}
                    className="enter-chip inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium text-[#05070a] transition-all duration-200 hover:-translate-y-[0.5px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>Enter</span>
                    <CornerDownLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                </div>
              </div>
            </form>
          )}

          {step === "email" && (
            <form onSubmit={handleEmailSubmit} noValidate className="space-y-5">
              <p className="text-[clamp(1.6rem,2.6vw,2.2rem)] font-medium leading-[1.15] tracking-[-0.025em] text-[#05070a]">
                And your email?
              </p>

              <div className="space-y-3">
                <input
                  ref={emailInputRef}
                  id="founding-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  disabled={submitting || isExpired}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="you@domain.com"
                  className="frameless-input w-full rounded-none bg-transparent pb-3 text-[clamp(1.1rem,1.65vw,1.38rem)] font-medium tracking-[-0.015em] text-[#05070a] placeholder:text-[#7c90a6] focus:outline-none disabled:opacity-50"
                />

                {error && (
                  <p role="alert" className="text-[12.5px] leading-snug text-[#9b2c2c]">
                    {error}
                  </p>
                )}

                <div className="flex items-center justify-between gap-3 pt-1">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setError(null);
                      animateToStep("name");
                    }}
                    className="inline-flex items-center gap-1 rounded-full px-1 py-1 text-[12.5px] text-[#4f6277] transition-colors hover:text-[#05070a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span>Back</span>
                  </button>

                  <button
                    type="submit"
                    disabled={submitting || isExpired}
                    className="enter-chip inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium text-[#05070a] transition-all duration-200 hover:-translate-y-[0.5px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Sending...</span>
                      </>
                    ) : (
                      <>
                        <span>Enter</span>
                        <CornerDownLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          )}

          {step === "otp" && (
            <form onSubmit={handleVerifySubmit} noValidate className="space-y-5">
              <div className="space-y-1.5">
                <p className="text-[clamp(1.6rem,2.6vw,2.15rem)] font-medium leading-[1.15] tracking-[-0.025em] text-[#05070a]">
                  Enter verification code
                </p>
                <p className="text-[13px] leading-snug text-[#4f6277]">
                  Sent to <span className="font-medium text-[#05070a]">{email}</span>
                  {expiresRemainingSeconds > 0 ? (
                    <>
                      {" · "}
                      <span className="tabular-nums">
                        {formatMmSs(expiresRemainingSeconds)}
                      </span>
                    </>
                  ) : (
                    <span className="text-[#9b2c2c]"> · Expired</span>
                  )}
                </p>
              </div>

              <div
                className="flex items-center gap-2.5 sm:gap-3"
                role="group"
                aria-label="Six-digit verification code"
              >
                {otpDigits.map((digit, index) => (
                  <input
                    key={index}
                    ref={(el) => {
                      otpRefs.current[index] = el;
                    }}
                    type="text"
                    inputMode="numeric"
                    autoComplete={index === 0 ? "one-time-code" : "off"}
                    maxLength={1}
                    disabled={submitting}
                    value={digit}
                    aria-label={`Digit ${index + 1}`}
                    onChange={(e) => handleOtpChange(index, e.target.value)}
                    onKeyDown={(e) => handleOtpKeyDown(index, e)}
                    onPaste={handleOtpPaste}
                    className="frameless-otp-input h-12 w-10 rounded-none bg-transparent text-center text-[1.45rem] font-medium tabular-nums text-[#05070a] focus:outline-none disabled:opacity-50 sm:w-11"
                  />
                ))}
              </div>

              {error && (
                <p role="alert" className="text-[12.5px] leading-snug text-[#9b2c2c]">
                  {error}
                </p>
              )}

              <div className="space-y-3 pt-1">
                <button
                  type="submit"
                  disabled={submitting || expiresRemainingSeconds === 0}
                  className="liquid-primary-button inline-flex items-center justify-center gap-2 rounded-full px-7 py-3 text-[13.5px] font-medium text-white transition-transform duration-200 hover:scale-[1.015] active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#05070a] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Verifying...</span>
                    </>
                  ) : (
                    <span>Verify &amp; Claim Access</span>
                  )}
                </button>

                <div className="flex items-center gap-5 text-[12px] text-[#4f6277]">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setError(null);
                      animateToStep("email");
                    }}
                    className="rounded-full py-0.5 transition-colors hover:text-[#05070a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c]"
                  >
                    Change email
                  </button>

                  <button
                    type="button"
                    disabled={submitting || resendRemainingSeconds > 0}
                    onClick={() => void requestOtp(true)}
                    className="inline-flex items-center gap-1 rounded-full py-0.5 font-medium text-[#1b2d40] transition-colors hover:text-[#05070a] disabled:cursor-not-allowed disabled:text-[#7b8ea3] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {resendRemainingSeconds > 0
                      ? `Resend in ${resendRemainingSeconds}s`
                      : "Resend"}
                  </button>
                </div>

                <p className="max-w-[380px] text-[11px] leading-[1.5] text-[#607388]">
                  {BENEFIT_TERMS_SHORT}
                </p>
              </div>
            </form>
          )}

          {step === "confirmed" && verifiedMember && (
            <div className="space-y-5">
              <div className="space-y-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/80 bg-white/45 px-3 py-1 text-[11px] font-medium text-[#0c233a] backdrop-blur-lg">
                  <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.85} />
                  <span>Founding Member</span>
                </span>
                <p className="text-[clamp(1.65rem,2.6vw,2.2rem)] font-medium leading-[1.15] tracking-[-0.025em] text-[#05070a]">
                  Welcome, {verifiedMember.fullName}
                </p>
                <p className="text-[13px] leading-snug text-[#4f6277]">
                  Reserved exclusively for{" "}
                  <span className="font-medium text-[#05070a]">
                    {verifiedMember.email}
                  </span>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <code className="select-text text-[clamp(1rem,1.4vw,1.22rem)] font-medium tracking-[0.06em] text-[#05070a] tabular-nums">
                  {verifiedMember.accessCode}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyCode()}
                  className="enter-chip inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[12px] font-medium text-[#05070a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c]"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>

              <p
                role="status"
                className={
                  verifiedMember.emailDelivery.status === "sent"
                    ? "text-[12px] leading-[1.5] text-[#2b4d3f]"
                    : "text-[12px] leading-[1.5] text-[#855411]"
                }
              >
                {verifiedMember.emailDelivery.status === "sent"
                  ? "Your confirmation and access code have been sent to your verified email."
                  : verifiedMember.emailDelivery.error ??
                    "Email delivery could not be completed. Please copy and save your code now."}
              </p>

              <p className="max-w-[380px] text-[11px] leading-[1.5] text-[#607388]">
                {verifiedMember.benefitsSummary}
              </p>

              <button
                type="button"
                onClick={onClose}
                className="liquid-primary-button inline-flex items-center justify-center rounded-full px-7 py-2.5 text-[13px] font-medium text-white transition-transform duration-200 hover:scale-[1.015] active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#05070a]"
              >
                Return to Countdown
              </button>
            </div>
          )}
        </div>
      </div>
  );
}
