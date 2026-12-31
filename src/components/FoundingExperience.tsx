"use client";

import gsap from "gsap";
import { ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Countdown3D } from "@/components/Countdown3D";
import {
  FoundingAccessPanel,
  type FlowStep,
} from "@/components/FoundingAccessPanel";
import { TARGET_TIMESTAMP_MS } from "@/lib/countdown";
import type { FoundingStatusResponse } from "@/lib/founding/contracts";

export function FoundingExperience() {
  const timerStageRef = useRef<HTMLDivElement>(null);
  const ctaGroupRef = useRef<HTMLDivElement>(null);
  const panelHostRef = useRef<HTMLDivElement>(null);
  const introNoteRef = useRef<HTMLParagraphElement>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [isReserved, setIsReserved] = useState(false);
  const [isExpired, setIsExpired] = useState(false);
  const [activeStep, setActiveStep] = useState<FlowStep>("name");
  const [introDismissed, setIntroDismissed] = useState(false);

  // Sync deadline & existing HttpOnly reservation state from server
  useEffect(() => {
    let active = true;
    const syncStatus = async () => {
      try {
        const res = await fetch("/api/founding/status", { cache: "no-store" });
        if (!res.ok || !active) return;
        const data = (await res.json()) as FoundingStatusResponse;
        if (!active) return;
        setIsReserved(data.isReserved);
        setIsExpired(!data.isOpen);
      } catch {
        // Fallback to local clock display only; API strictly enforces deadline
        if (active) {
          setIsExpired(Date.now() >= TARGET_TIMESTAMP_MS);
        }
      }
    };
    void syncStatus();

    const remaining = TARGET_TIMESTAMP_MS - Date.now();
    if (remaining > 0 && remaining < 2_147_483_647) {
      const expireTimer = window.setTimeout(() => setIsExpired(true), remaining + 25);
      return () => {
        active = false;
        window.clearTimeout(expireTimer);
      };
    }

    return () => {
      active = false;
    };
  }, []);

  // Gentle CTA entrance after the 3D countdown settles
  useEffect(() => {
    const ctaEl = ctaGroupRef.current;
    if (!ctaEl) return;

    const ctx = gsap.context(() => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: reduce)", () => {
        gsap.set(ctaEl, { opacity: 1, y: 0 });
      });
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.fromTo(
          ctaEl,
          { opacity: 0, y: 12 },
          { opacity: 1, y: 0, duration: 0.9, delay: 0.42, ease: "expo.out" }
        );
      });
    }, ctaGroupRef);

    return () => ctx.revert();
  }, []);

  // Cinematic GSAP split transition between centered hero and registration view
  useEffect(() => {
    const timerEl = timerStageRef.current;
    const ctaEl = ctaGroupRef.current;
    const panelEl = panelHostRef.current;
    if (!timerEl || !ctaEl || !panelEl) return;

    const applyLayout = (immediate: boolean) => {
      const w = window.innerWidth || 1440;
      const isDesktop = w >= 980;
      const duration = immediate ? 0 : 0.85;
      const ease = "expo.inOut";

      if (isOpen) {
        if (isDesktop) {
          const shiftX = -Math.min(w * 0.23, 330);
          gsap.to(timerEl, {
            x: shiftX,
            y: 0,
            scale: 0.62,
            opacity: 1,
            duration,
            ease,
            overwrite: "auto",
          });
          gsap.to(panelEl, {
            opacity: 1,
            x: 0,
            y: 0,
            scale: 1,
            duration: immediate ? 0 : 0.72,
            delay: immediate ? 0 : 0.14,
            ease: "expo.out",
            overwrite: "auto",
          });
        } else {
          const h = window.innerHeight || 844;
          const canShowMiniTimer = h >= 760;
          gsap.to(timerEl, {
            x: 0,
            y: canShowMiniTimer ? -h * 0.355 : -40,
            scale: canShowMiniTimer ? 0.52 : 0.82,
            opacity: canShowMiniTimer ? 1 : 0,
            duration,
            ease,
            overwrite: "auto",
          });
          gsap.to(panelEl, {
            opacity: 1,
            x: 0,
            y: 0,
            scale: 1,
            duration: immediate ? 0 : 0.65,
            delay: immediate ? 0 : 0.12,
            ease: "expo.out",
            overwrite: "auto",
          });
        }

        gsap.to(ctaEl, {
          opacity: 0,
          y: 10,
          duration: immediate ? 0 : 0.28,
          ease: "power2.out",
          overwrite: "auto",
        });
      } else {
        gsap.to(timerEl, {
          x: 0,
          y: 0,
          scale: 1,
          opacity: 1,
          duration,
          ease,
          overwrite: "auto",
        });
        gsap.to(panelEl, {
          opacity: 0,
          x: isDesktop ? 36 : 0,
          y: isDesktop ? 0 : 28,
          scale: 0.97,
          duration: immediate ? 0 : 0.38,
          ease: "power2.in",
          overwrite: "auto",
        });
        gsap.to(ctaEl, {
          opacity: 1,
          y: 0,
          duration: immediate ? 0 : 0.58,
          delay: immediate ? 0 : 0.28,
          ease: "expo.out",
          overwrite: "auto",
        });
      }
    };

    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    applyLayout(prefersReduced);

    const onResize = () => applyLayout(true);
    window.addEventListener("resize", onResize, { passive: true });
    return () => window.removeEventListener("resize", onResize);
  }, [isOpen]);

  const handleOpen = useCallback(() => {
    if (isReserved || isExpired) return;
    setIntroDismissed(false);
    setActiveStep("name");
    setIsOpen(true);
  }, [isReserved, isExpired]);

  const handleClose = useCallback(() => {
    setIsOpen(false);
  }, []);

  const handleReserved = useCallback(() => {
    setIsReserved(true);
  }, []);

  const handleStepChange = useCallback((nextStep: FlowStep) => {
    setActiveStep(nextStep);
    if (nextStep !== "name") {
      setIntroDismissed(true);
    }
  }, []);

  // Choreographed launch intro note:
  // Beat 1 (0s): enters slightly below & left of × at larger display scale
  // Beat 2 (5s): smoothly shrinks to quiet normal scale as the Name prompt arrives
  // Beat 3 (after Name submitted): fades softly away permanently for this session
  useEffect(() => {
    const noteEl = introNoteRef.current;
    if (!noteEl) return;

    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    const ctx = gsap.context(() => {
      if (!isOpen) {
        gsap.set(noteEl, { opacity: 0, y: 10, scale: 1, filter: "blur(0px)" });
        return;
      }

      if (introDismissed || activeStep !== "name") {
        gsap.to(noteEl, {
          opacity: 0,
          y: -14,
          filter: prefersReduced ? "none" : "blur(6px)",
          duration: prefersReduced ? 0 : 0.36,
          ease: "power2.in",
          overwrite: "auto",
        });
        return;
      }

      if (prefersReduced) {
        gsap.set(noteEl, { opacity: 0.78, y: 0, scale: 1, filter: "none" });
        return;
      }

      const tl = gsap.timeline();
      tl.fromTo(
        noteEl,
        { opacity: 0, y: 14, scale: 1.24, filter: "blur(6px)" },
        {
          opacity: 1,
          y: 0,
          scale: 1.24,
          filter: "blur(0px)",
          duration: 0.55,
          ease: "expo.out",
        }
      ).to(
        noteEl,
        {
          scale: 1,
          opacity: 0.76,
          duration: 0.65,
          ease: "expo.out",
          clearProps: "filter",
        },
        5.0
      );
    }, introNoteRef);

    return () => ctx.revert();
  }, [isOpen, activeStep, introDismissed]);

  return (
    <div className="relative h-full w-full">
      {/* Subtle rounded-corner fillet filter for sharp numeral tips */}
      <svg
        width="0"
        height="0"
        className="pointer-events-none fixed"
        aria-hidden="true"
      >
        <defs>
          <filter id="soft-corner-fillet">
            <feGaussianBlur in="SourceGraphic" stdDeviation="0.5" result="b" />
            <feColorMatrix
              in="b"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 15 -6.5"
              result="r"
            />
            <feComposite in="SourceGraphic" in2="r" operator="over" />
          </filter>
        </defs>
      </svg>

      {/* Minimal frameless close control pinned to viewport top-right */}
      {isOpen && (
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close founding access flow"
          className="fixed right-[max(clamp(20px,3vw,36px),env(safe-area-inset-right))] top-[max(clamp(18px,3vw,32px),env(safe-area-inset-top))] z-30 inline-flex h-10 w-10 items-center justify-center rounded-full text-[#314154] transition-colors duration-200 hover:bg-white/45 hover:text-[#05070a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c]"
        >
          <X className="h-[18px] w-[18px]" strokeWidth={1.75} />
        </button>
      )}

      {/* Short pre-launch intro note (starts big just left & below ×, scales normal at 1s, vanishes after Name) */}
      <p
        ref={introNoteRef}
        aria-hidden={!isOpen || introDismissed || activeStep !== "name"}
        className="pointer-events-none fixed left-6 right-6 top-[168px] z-20 max-w-[340px] origin-top-left text-left text-[13.5px] font-normal leading-[1.52] tracking-[-0.01em] text-[#28384a] opacity-0 min-[980px]:left-auto min-[980px]:right-[calc(max(clamp(20px,3vw,36px),env(safe-area-inset-right))+50px)] min-[980px]:top-[max(clamp(54px,7.5vh,66px),calc(env(safe-area-inset-top)+34px))] min-[980px]:max-w-[360px] min-[980px]:origin-top-right min-[980px]:text-right min-[980px]:text-[13.5px]"
      >
        Flyig hasn’t launched yet. Verify your email before zero to reserve
        Founding Access and unlock early lifetime member rewards when we go live.
      </p>

      {/* Centerpiece 3D countdown stage (scales & glides left on claim) */}
      <div
        ref={timerStageRef}
        className="pointer-events-none absolute inset-0 flex items-center justify-center"
      >
        <Countdown3D />
      </div>

      {/* Minimal Founding Access CTA below the 3D countdown */}
      <div
        ref={ctaGroupRef}
        className={
          isOpen
            ? "pointer-events-none fixed inset-x-0 bottom-[max(clamp(28px,6vh,68px),env(safe-area-inset-bottom))] z-10 flex flex-col items-center gap-2.5 px-5 text-center opacity-0"
            : "fixed inset-x-0 bottom-[max(clamp(28px,6vh,68px),env(safe-area-inset-bottom))] z-10 flex flex-col items-center gap-2.5 px-5 text-center opacity-0"
        }
      >
        {isReserved ? (
          <div
            role="status"
            className="liquid-glass-pill inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-[13px] font-medium text-[#0c233a] backdrop-blur-xl backdrop-saturate-150"
          >
            <ShieldCheck className="h-4 w-4" strokeWidth={1.85} />
            <span>Access Reserved</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              disabled={isExpired}
              onClick={handleOpen}
              className="liquid-glass-button inline-flex items-center justify-center rounded-full px-6 py-2.5 text-[13.5px] font-medium tracking-[-0.01em] text-[#05070a] backdrop-blur-xl backdrop-saturate-150 transition-transform duration-200 hover:-translate-y-[1px] active:translate-y-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1f3b5c] disabled:cursor-not-allowed disabled:opacity-55"
            >
              {isExpired ? "Founding Window Closed" : "Claim Founding Access"}
            </button>
            <p className="max-w-[360px] text-[12px] font-normal leading-snug tracking-[-0.005em] text-[#4b5d73]">
              Lifetime access. Reserved for those who arrive before zero.
            </p>
          </>
        )}
      </div>

      {/* Liquid-glass registration / OTP / reward panel */}
      <div
        ref={panelHostRef}
        className={
          isOpen
            ? "pointer-events-auto fixed inset-x-0 bottom-0 top-[256px] z-20 flex items-start justify-center overflow-y-auto px-6 pb-8 pt-4 opacity-0 min-[980px]:inset-y-0 min-[980px]:left-auto min-[980px]:right-[clamp(36px,6.5vw,108px)] min-[980px]:top-0 min-[980px]:w-[460px] min-[980px]:items-center min-[980px]:px-0 min-[980px]:pt-0 min-[980px]:pb-0"
            : "pointer-events-none fixed inset-x-0 bottom-0 top-[256px] z-20 flex items-start justify-center overflow-y-auto px-6 pb-8 pt-4 opacity-0 min-[980px]:inset-y-0 min-[980px]:left-auto min-[980px]:right-[clamp(36px,6.5vw,108px)] min-[980px]:top-0 min-[980px]:w-[460px] min-[980px]:items-center min-[980px]:px-0 min-[980px]:pt-0 min-[980px]:pb-0"
        }
      >
        <FoundingAccessPanel
          isOpen={isOpen}
          isExpired={isExpired}
          introDelayMs={introDismissed ? 0 : 5000}
          onStepChange={handleStepChange}
          onClose={handleClose}
          onReserved={handleReserved}
        />
      </div>
    </div>
  );
}
