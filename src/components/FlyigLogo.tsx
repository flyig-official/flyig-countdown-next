"use client";

import gsap from "gsap";
import { useEffect, useRef } from "react";

export function FlyigLogo() {
  const pillRef = useRef<HTMLElement>(null);
  const causticRef = useRef<HTMLSpanElement>(null);
  const logoRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const pillEl = pillRef.current;
    const causticEl = causticRef.current;
    const logoEl = logoRef.current;
    if (!pillEl || !causticEl || !logoEl) return;

    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    if (prefersReduced) return;

    // Smooth elastic liquid-droplet spring state
    const target = {
      x: 0,
      y: 0,
      rotX: 0,
      rotY: 0,
      scaleX: 1,
      scaleY: 1,
      causticX: 0,
      causticY: 0,
      causticOpacity: 0,
    };

    const current = { ...target };

    const handlePointerMove = (event: PointerEvent) => {
      const rect = pillEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      const dx = event.clientX - cx;
      const dy = event.clientY - cy;
      const dist = Math.hypot(dx, dy);

      // Magnetic liquid pull zone extends slightly beyond the capsule
      const pullRadius = Math.max(rect.width, 160) * 1.15;
      if (dist < pullRadius) {
        const strength = 1 - dist / pullRadius;
        const nx = Math.max(-1, Math.min(1, dx / (rect.width * 0.55)));
        const ny = Math.max(-1, Math.min(1, dy / (rect.height * 0.8)));

        target.x = nx * 6.5 * strength;
        target.y = ny * 4.2 * strength;
        target.rotY = nx * 9.5 * strength;
        target.rotX = -ny * 7.5 * strength;

        // Subtle liquid surface-tension squash & stretch on hover
        const hoverBoost = dist < rect.width * 0.65 ? 1 : strength * 0.65;
        target.scaleX = 1 + Math.abs(nx) * 0.035 * hoverBoost + 0.015 * hoverBoost;
        target.scaleY = 1 + Math.abs(ny) * 0.025 * hoverBoost - Math.abs(nx) * 0.012 * hoverBoost;

        target.causticX = nx * 42;
        target.causticY = ny * 18;
        target.causticOpacity = Math.min(0.95, 0.25 + strength * 0.72);
      } else {
        target.x = 0;
        target.y = 0;
        target.rotX = 0;
        target.rotY = 0;
        target.scaleX = 1;
        target.scaleY = 1;
        target.causticOpacity = 0;
      }
    };

    const handlePointerLeave = () => {
      target.x = 0;
      target.y = 0;
      target.rotX = 0;
      target.rotY = 0;
      target.scaleX = 1;
      target.scaleY = 1;
      target.causticOpacity = 0;
    };

    const ctx = gsap.context(() => {
      const onTick = (_time: number, deltaTimeMs: number) => {
        if (document.hidden) return;
        const dt = Math.min(deltaTimeMs / 1000, 0.05);
        const alpha = 1 - Math.exp(-8.5 * dt);
        const lightAlpha = 1 - Math.exp(-10.5 * dt);

        current.x += (target.x - current.x) * alpha;
        current.y += (target.y - current.y) * alpha;
        current.rotX += (target.rotX - current.rotX) * alpha;
        current.rotY += (target.rotY - current.rotY) * alpha;
        current.scaleX += (target.scaleX - current.scaleX) * alpha;
        current.scaleY += (target.scaleY - current.scaleY) * alpha;

        current.causticX += (target.causticX - current.causticX) * lightAlpha;
        current.causticY += (target.causticY - current.causticY) * lightAlpha;
        current.causticOpacity +=
          (target.causticOpacity - current.causticOpacity) * lightAlpha;

        pillEl.style.transform = `perspective(520px) translate3d(${current.x.toFixed(2)}px, ${current.y.toFixed(2)}px, 0) rotateX(${current.rotX.toFixed(2)}deg) rotateY(${current.rotY.toFixed(2)}deg) scale(${current.scaleX.toFixed(4)}, ${current.scaleY.toFixed(4)})`;

        causticEl.style.transform = `translate3d(${current.causticX.toFixed(1)}%, ${current.causticY.toFixed(1)}%, 0)`;
        causticEl.style.opacity = current.causticOpacity.toFixed(3);

        // Subtle inner parallax on the logo mark for genuine liquid lens depth
        logoEl.style.transform = `translate3d(${(current.x * 0.24).toFixed(2)}px, ${(current.y * 0.24).toFixed(2)}px, 0)`;
      };

      gsap.ticker.add(onTick);
      return () => {
        gsap.ticker.remove(onTick);
      };
    }, pillRef);

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.addEventListener("mouseleave", handlePointerLeave, { passive: true });
    window.addEventListener("blur", handlePointerLeave, { passive: true });

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("mouseleave", handlePointerLeave);
      window.removeEventListener("blur", handlePointerLeave);
      ctx.revert();
    };
  }, []);

  return (
    <div className="pointer-events-none fixed inset-x-0 top-[max(clamp(16px,2.8vw,28px),env(safe-area-inset-top))] z-20 flex justify-center">
      <header
        ref={pillRef}
        data-flyig-brand=""
        className="flyig-liquid-pill pointer-events-auto relative inline-flex items-center justify-center overflow-hidden rounded-full px-[clamp(20px,2.2vw,28px)] py-[clamp(9px,0.9vw,11px)] opacity-0 backdrop-blur-2xl backdrop-saturate-[1.8]"
        aria-label="Flyig"
      >
        {/* Dynamic cursor-tracked liquid caustic refraction droplet */}
        <span
          ref={causticRef}
          aria-hidden="true"
          className="liquid-pill-caustic pointer-events-none absolute -inset-4 opacity-0"
        />

        {/* Crisp top liquid meniscus rim highlight */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-[1px] h-[1px] rounded-full bg-gradient-to-r from-transparent via-white/95 to-transparent"
        />

        <img
          ref={logoRef}
          src="/flyig-logo.png"
          alt="Flyig"
          draggable={false}
          className="relative z-[1] block h-[clamp(20px,1.9vw,25px)] w-auto select-none object-contain will-change-transform"
        />
      </header>
    </div>
  );
}
