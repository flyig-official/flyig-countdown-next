"use client";

import gsap from "gsap";
import { useEffect, useRef } from "react";
import { createTickSoundEngine } from "@/lib/audio/tick";
import {
  AMBIENT_SHADOW_Z,
  CONTACT_SHADOW_Z,
  EXTRUSION_SLICES,
  FRONT_FACE_Z,
  TARGET_ISO_IST,
  TARGET_TIMESTAMP_MS,
  formatRemaining,
  getAriaCountdownLabel,
  getDepthScale,
  getNextTickDelayMs,
  getStructurePattern,
} from "@/lib/countdown";

function createLayerSlots(container: HTMLElement, formatted: string): void {
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < formatted.length; i += 1) {
    const ch = formatted[i];
    if (ch === undefined) continue;

    if (ch === ":") {
      const sep = document.createElement("span");
      sep.className = "sep-slot";
      sep.setAttribute("aria-hidden", "true");

      const topDot = document.createElement("span");
      topDot.className = "sep-dot";

      const bottomDot = document.createElement("span");
      bottomDot.className = "sep-dot";

      sep.appendChild(topDot);
      sep.appendChild(bottomDot);
      fragment.appendChild(sep);
    } else {
      const slot = document.createElement("span");
      slot.className = "digit-slot";

      const glyph = document.createElement("span");
      glyph.className = "digit-glyph";
      glyph.textContent = ch;

      slot.appendChild(glyph);
      fragment.appendChild(slot);
    }
  }

  container.textContent = "";
  container.appendChild(fragment);
}

interface ReflectionState {
  bgPosX: number;
  bgPosY: number;
  sweepOffset: number;
}

export function Countdown3D() {
  const rigRef = useRef<HTMLDivElement>(null);
  const sculptureRef = useRef<HTMLDivElement>(null);
  const faceRef = useRef<HTMLTimeElement>(null);
  const ambientShadowRef = useRef<HTMLDivElement>(null);
  const contactShadowRef = useRef<HTMLDivElement>(null);
  const sliceRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    const rigEl = rigRef.current;
    const sculptureEl = sculptureRef.current;
    const faceEl = faceRef.current;
    const ambientShadowEl = ambientShadowRef.current;
    const contactShadowEl = contactShadowRef.current;
    const brandEl = document.querySelector<HTMLElement>("[data-flyig-brand]");

    if (!rigEl || !sculptureEl || !faceEl || !ambientShadowEl || !contactShadowEl) {
      return;
    }

    const sliceEls = sliceRefs.current.filter(
      (el): el is HTMLDivElement => el !== null
    );
    const allLayers: readonly HTMLElement[] = [
      faceEl,
      ...sliceEls,
      ambientShadowEl,
      contactShadowEl,
    ];

    let depthScale = getDepthScale(window.innerWidth || 1440);
    let currentPattern = "";
    let prevFormatted = "";
    let tickTimeoutId: number | null = null;
    let reachedZero = false;
    let frontShineNodes: HTMLElement[] = [];
    const tickAudio = createTickSoundEngine();

    // Smooth blended pointer state — eliminates any jerk when leaving/entering window
    const pointer = {
      nx: -0.2,
      ny: -0.15,
      active: false,
      lastMoveAt: 0,
      weight: 0, // smoothly interpolated 0 (idle) <-> 1 (pointer steering)
    };

    // Single unified physics state driven directly by gsap.ticker (no competing quickTo double-easing)
    const pose = {
      rotX: 3.5,
      rotY: -5.5,
      x: 0,
      y: 0,
      ambX: 8,
      ambY: 22,
      conX: 3,
      conY: 10,
      lightNx: -0.2,
      lightNy: -0.15,
    };

    const reflection: ReflectionState = {
      bgPosX: 50,
      bgPosY: 42,
      sweepOffset: 16,
    };

    function refreshFrontShineNodes(): void {
      if (!faceEl) return;
      frontShineNodes = Array.from(
        faceEl.querySelectorAll<HTMLElement>(".digit-glyph, .sep-dot")
      );
    }

    function applyReflection(posX: number, posY: number): void {
      const value = `${posX.toFixed(2)}% ${posY.toFixed(2)}%`;
      for (let i = 0; i < frontShineNodes.length; i += 1) {
        const node = frontShineNodes[i];
        if (node) {
          node.style.backgroundPosition = value;
        }
      }
    }

    function applyDepthTransforms(): void {
      if (!faceEl || !ambientShadowEl || !contactShadowEl) return;
      gsap.set(faceEl, { z: FRONT_FACE_Z * depthScale });

      for (let i = 0; i < sliceEls.length; i += 1) {
        const slice = sliceEls[i];
        const spec = EXTRUSION_SLICES[i];
        if (slice && spec) {
          gsap.set(slice, { z: spec.z * depthScale });
        }
      }

      gsap.set(ambientShadowEl, { z: AMBIENT_SHADOW_Z * depthScale });
      gsap.set(contactShadowEl, { z: CONTACT_SHADOW_Z * depthScale });
    }

    /*
     * Seamless optical focus-blur digit transition:
     * Zero hard clipping edge, zero cut line — the entire 3D numeral dissolves
     * smoothly out of focus while the next numeral glides softly into sharp clarity.
     */
    function animateSlotChange(
      slot: Element,
      nextChar: string,
      animate: boolean,
      layerKind: "front" | "slice" | "shadow",
      reducedMotion: boolean
    ): void {
      const active = slot.querySelector<HTMLElement>(
        ".digit-glyph:not([data-exiting='true'])"
      );
      if (active && active.textContent === nextChar) return;

      if (!animate || reducedMotion) {
        if (active) {
          gsap.killTweensOf(active);
          active.textContent = nextChar;
          gsap.set(active, {
            yPercent: 0,
            scale: 1,
            opacity: 1,
            filter: "blur(0px)",
          });
        } else {
          const glyph = document.createElement("span");
          glyph.className = "digit-glyph";
          glyph.textContent = nextChar;
          slot.appendChild(glyph);
        }

        slot
          .querySelectorAll<HTMLElement>("[data-exiting='true']")
          .forEach((node) => {
            gsap.killTweensOf(node);
            node.remove();
          });

        if (layerKind === "front") refreshFrontShineNodes();
        return;
      }

      slot
        .querySelectorAll<HTMLElement>("[data-exiting='true']")
        .forEach((node) => {
          gsap.killTweensOf(node);
          node.remove();
        });

      const isFront = layerKind === "front";
      const outBlur = layerKind === "shadow" ? "blur(4px)" : "blur(6px)";
      const inBlur = layerKind === "shadow" ? "blur(4px)" : "blur(6px)";
      const outDuration = isFront ? 0.36 : 0.28;
      const inDuration = isFront ? 0.52 : 0.44;
      const inDelay = isFront ? 0.06 : 0.08;

      if (active) {
        active.dataset.exiting = "true";
        active.setAttribute("aria-hidden", "true");
        gsap.killTweensOf(active);
        gsap.to(active, {
          yPercent: -58,
          scale: 0.96,
          opacity: 0,
          filter: outBlur,
          duration: outDuration,
          ease: "power2.in",
          onComplete: () => {
            active.remove();
            if (isFront) refreshFrontShineNodes();
          },
        });
      }

      const incoming = document.createElement("span");
      incoming.className = "digit-glyph";
      incoming.textContent = nextChar;
      if (isFront) {
        incoming.style.backgroundPosition = `${reflection.bgPosX.toFixed(1)}% ${reflection.bgPosY.toFixed(1)}%`;
      }
      slot.appendChild(incoming);

      gsap.fromTo(
        incoming,
        {
          yPercent: 56,
          scale: 0.97,
          opacity: 0,
          filter: inBlur,
        },
        {
          yPercent: 0,
          scale: 1,
          opacity: 1,
          filter: "blur(0px)",
          duration: inDuration,
          delay: inDelay,
          ease: "expo.out",
          clearProps: "filter",
        }
      );

      if (isFront) refreshFrontShineNodes();
    }

    let reducedMotionActive = false;

    function renderTime(formatted: string, animate: boolean): void {
      if (!rigEl || !faceEl) return;

      const isExtended = formatted.length > 8;
      rigEl.classList.toggle("is-extended", isExtended);

      const pattern = getStructurePattern(formatted);
      if (pattern !== currentPattern) {
        for (let i = 0; i < allLayers.length; i += 1) {
          const layer = allLayers[i];
          if (layer) createLayerSlots(layer, formatted);
        }
        currentPattern = pattern;
        prevFormatted = formatted;
        refreshFrontShineNodes();
        applyReflection(reflection.bgPosX, reflection.bgPosY);
      } else if (formatted !== prevFormatted) {
        for (let i = 0; i < formatted.length; i += 1) {
          const nextChar = formatted[i];
          const prevChar = prevFormatted[i];
          if (nextChar === undefined || nextChar === ":" || nextChar === prevChar) {
            continue;
          }

          for (let layerIdx = 0; layerIdx < allLayers.length; layerIdx += 1) {
            const layer = allLayers[layerIdx];
            const slot = layer?.children[i];
            if (!slot) continue;

            const kind: "front" | "slice" | "shadow" =
              layerIdx === 0
                ? "front"
                : layerIdx >= allLayers.length - 2
                  ? "shadow"
                  : "slice";

            animateSlotChange(slot, nextChar, animate, kind, reducedMotionActive);
          }
        }
        prevFormatted = formatted;
      }

      faceEl.setAttribute("aria-label", getAriaCountdownLabel(formatted));
      faceEl.setAttribute("datetime", TARGET_ISO_IST);
    }

    function runReflectionSweep(): void {
      if (reducedMotionActive) return;
      reflection.sweepOffset = 18;
      gsap.to(reflection, {
        sweepOffset: 0,
        duration: 1.8,
        ease: "power2.out",
        overwrite: "auto",
      });
    }

    function clearTickTimer(): void {
      if (tickTimeoutId !== null) {
        window.clearTimeout(tickTimeoutId);
        tickTimeoutId = null;
      }
    }

    function scheduleNextTick(): void {
      clearTickTimer();

      const remaining = TARGET_TIMESTAMP_MS - Date.now();
      if (remaining <= 0) {
        renderTime("00:00:00", prevFormatted !== "");
        if (!reachedZero) {
          reachedZero = true;
          runReflectionSweep();
        }
        return;
      }

      const delay = getNextTickDelayMs(remaining);
      tickTimeoutId = window.setTimeout(() => {
        const nextRemaining = TARGET_TIMESTAMP_MS - Date.now();
        const nextFormatted = formatRemaining(nextRemaining);
        renderTime(nextFormatted, true);
        if (nextRemaining > 0 && !reducedMotionActive) {
          const wholeSec = Math.ceil(nextRemaining / 1000);
          tickAudio.playTick(wholeSec % 2 === 0);
        }
        scheduleNextTick();
      }, delay);
    }

    const handleResize = (): void => {
      depthScale = getDepthScale(window.innerWidth || 1440);
      applyDepthTransforms();
    };

    const handlePointerMove = (event: PointerEvent): void => {
      if (reducedMotionActive) return;
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      const rawX = Math.max(-1, Math.min(1, (event.clientX / w) * 2 - 1));
      const rawY = Math.max(-1, Math.min(1, (event.clientY / h) * 2 - 1));

      // Gentle soft-curve near window borders so edge exits feel cushioned
      pointer.nx = Math.sign(rawX) * Math.pow(Math.abs(rawX), 1.06);
      pointer.ny = Math.sign(rawY) * Math.pow(Math.abs(rawY), 1.06);
      pointer.active = true;
      pointer.lastMoveAt = performance.now();
    };

    const handlePointerLeave = (): void => {
      // Never snap targets — simply lower active flag so weight eases back smoothly
      pointer.active = false;
    };

    const handlePointerUp = (event: PointerEvent): void => {
      if (event.pointerType === "touch") {
        handlePointerLeave();
      }
    };

    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        clearTickTimer();
        gsap.ticker.sleep();
      } else {
        pointer.active = false;
        renderTime(formatRemaining(TARGET_TIMESTAMP_MS - Date.now()), false);
        scheduleNextTick();
        if (!reducedMotionActive) {
          gsap.ticker.wake();
        }
      }
    };

    // Scope all GSAP animations cleanly for React 19 Strict Mode
    const ctx = gsap.context(() => {
      applyDepthTransforms();
      renderTime(formatRemaining(TARGET_TIMESTAMP_MS - Date.now()), false);
      scheduleNextTick();

      const mm = gsap.matchMedia();

      mm.add("(prefers-reduced-motion: reduce)", () => {
        reducedMotionActive = true;
        reflection.sweepOffset = 0;
        reflection.bgPosX = 50;
        reflection.bgPosY = 42;

        if (brandEl) {
          gsap.set(brandEl, { opacity: 1, y: 0 });
        }
        gsap.set(rigEl, { opacity: 1, scale: 1, y: 0 });
        gsap.set(sculptureEl, { rotationX: 5, rotationY: -7, x: 0, y: 0 });
        gsap.set(ambientShadowEl, { x: 10, y: 24, z: AMBIENT_SHADOW_Z * depthScale });
        gsap.set(contactShadowEl, { x: 4, y: 11, z: CONTACT_SHADOW_Z * depthScale });
        applyReflection(50, 42);
      });

      mm.add("(prefers-reduced-motion: no-preference)", () => {
        reducedMotionActive = false;

        // Single orchestrated GSAP entrance timeline
        const entrance = gsap.timeline({ defaults: { ease: "expo.out" } });
        if (brandEl) {
          entrance.fromTo(
            brandEl,
            { opacity: 0, y: -8 },
            { opacity: 1, y: 0, duration: 0.85 },
            0.05
          );
        }
        entrance.fromTo(
          rigEl,
          { opacity: 0, scale: 0.968, y: 10 },
          { opacity: 1, scale: 1, y: 0, duration: 1.05 },
          0.1
        );

        runReflectionSweep();

        let ambientTime = 0;

        const onTick = (_time: number, deltaTimeMs: number): void => {
          if (document.hidden) return;
          const dt = Math.min(deltaTimeMs / 1000, 0.05);
          ambientTime += dt;

          const now = performance.now();
          const wantInteractive = pointer.active && now - pointer.lastMoveAt < 3200;

          // Smoothly blend weight 0 <-> 1 so entering/leaving window has ZERO jerk
          const targetWeight = wantInteractive ? 1 : 0;
          const weightLambda = wantInteractive ? 4.2 : 1.6;
          pointer.weight +=
            (targetWeight - pointer.weight) * (1 - Math.exp(-weightLambda * dt));

          // Calm, slow showroom orbit when cursor is away
          const idleRotY = Math.sin(ambientTime * 0.36) * 7.2;
          const idleRotX = 2.6 + Math.cos(ambientTime * 0.28) * 3.0;
          const idleLightX = Math.sin(ambientTime * 0.36) * 0.45;
          const idleLightY = -0.18 + Math.cos(ambientTime * 0.28) * 0.16;

          // Pointer-steered target angle
          const ptrRotY = pointer.nx * 14.5;
          const ptrRotX = -pointer.ny * 9.5;
          const ptrLightX = pointer.nx;
          const ptrLightY = pointer.ny;

          // Continuous weighted blend — mathematically smooth across every boundary
          const w = pointer.weight;
          const targetRotY = idleRotY * (1 - w) + ptrRotY * w;
          const targetRotX = idleRotX * (1 - w) + ptrRotX * w;
          const targetX = pointer.nx * 6 * w;
          const targetY = pointer.ny * 4.5 * w;
          const targetLightX = idleLightX * (1 - w) + ptrLightX * w;
          const targetLightY = idleLightY * (1 - w) + ptrLightY * w;

          // Single silky exponential damping (no double-easing, zero overshoot/snap)
          const poseAlpha = 1 - Math.exp(-4.6 * dt);
          pose.rotY += (targetRotY - pose.rotY) * poseAlpha;
          pose.rotX += (targetRotX - pose.rotX) * poseAlpha;
          pose.x += (targetX - pose.x) * poseAlpha;
          pose.y += (targetY - pose.y) * poseAlpha;

          pose.lightNx += (targetLightX - pose.lightNx) * poseAlpha;
          pose.lightNy += (targetLightY - pose.lightNy) * poseAlpha;

          pose.ambX = -pose.lightNx * 22;
          pose.ambY = 24 - pose.lightNy * 13;
          pose.conX = -pose.lightNx * 9;
          pose.conY = 11 - pose.lightNy * 6;

          // Direct transform writes on GPU compositor layers
          sculptureEl.style.transform = `rotateX(${pose.rotX.toFixed(3)}deg) rotateY(${pose.rotY.toFixed(3)}deg) translate3d(${pose.x.toFixed(2)}px, ${pose.y.toFixed(2)}px, 0)`;
          ambientShadowEl.style.transform = `translate3d(${pose.ambX.toFixed(2)}px, ${pose.ambY.toFixed(2)}px, ${(AMBIENT_SHADOW_Z * depthScale).toFixed(2)}px)`;
          contactShadowEl.style.transform = `translate3d(${pose.conX.toFixed(2)}px, ${pose.conY.toFixed(2)}px, ${(CONTACT_SHADOW_Z * depthScale).toFixed(2)}px)`;

          // Wide, velvety diffused glow shifts very gently — zero harsh line
          const posX = 50 + pose.lightNx * 16;
          const posY = Math.max(
            22,
            Math.min(72, 42 + pose.lightNy * 18 + reflection.sweepOffset)
          );
          reflection.bgPosX = posX;
          reflection.bgPosY = posY;
          applyReflection(posX, posY);
        };

        gsap.ticker.add(onTick);

        return () => {
          gsap.ticker.remove(onTick);
        };
      });
    }, rigRef);

    const unlockAudio = (): void => {
      tickAudio.unlock();
    };

    window.addEventListener("pointerdown", unlockAudio, { passive: true });
    window.addEventListener("keydown", unlockAudio, { passive: true });
    window.addEventListener("resize", handleResize, { passive: true });
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointercancel", handlePointerLeave, { passive: true });
    window.addEventListener("pointerup", handlePointerUp, { passive: true });
    document.documentElement.addEventListener("pointerleave", handlePointerLeave, {
      passive: true,
    });
    document.addEventListener("mouseleave", handlePointerLeave, { passive: true });
    window.addEventListener("blur", handlePointerLeave, { passive: true });
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      clearTickTimer();
      tickAudio.dispose();
      window.removeEventListener("pointerdown", unlockAudio);
      window.removeEventListener("keydown", unlockAudio);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointercancel", handlePointerLeave);
      window.removeEventListener("pointerup", handlePointerUp);
      document.documentElement.removeEventListener("pointerleave", handlePointerLeave);
      document.removeEventListener("mouseleave", handlePointerLeave);
      window.removeEventListener("blur", handlePointerLeave);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      ctx.revert();
    };
  }, []);

  return (
    <div
      ref={rigRef}
      className="timer-perspective relative grid place-items-center opacity-0"
    >
      <div
        ref={sculptureRef}
        className="timer-3d-sculpture relative inline-grid place-items-center"
      >
        <div
          ref={ambientShadowRef}
          className="timer-layer-metrics timer-shadow-ambient pointer-events-none col-start-1 row-start-1 inline-flex items-center justify-center"
          aria-hidden="true"
        />
        <div
          ref={contactShadowRef}
          className="timer-layer-metrics timer-shadow-contact pointer-events-none col-start-1 row-start-1 inline-flex items-center justify-center"
          aria-hidden="true"
        />

        <div
          className="timer-extrusion-stack pointer-events-none col-start-1 row-start-1 inline-grid place-items-center"
          aria-hidden="true"
        >
          {EXTRUSION_SLICES.map((slice, index) => (
            <div
              key={slice.z}
              ref={(el) => {
                sliceRefs.current[index] = el;
              }}
              className="timer-layer-metrics timer-depth-slice pointer-events-none col-start-1 row-start-1 inline-flex items-center justify-center"
              style={{ color: slice.color }}
            />
          ))}
        </div>

        <time
          ref={faceRef}
          className="timer-layer-metrics timer-front-face relative col-start-1 row-start-1 inline-flex items-center justify-center"
          role="timer"
          aria-live="off"
          aria-label="Countdown to January 1, 2027 at 12:00 AM IST"
        />
      </div>
    </div>
  );
}
