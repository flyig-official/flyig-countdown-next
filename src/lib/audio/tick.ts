/**
 * Smooth, clearly audible Web Audio API mechanical watchmaker tick-tock synthesizer.
 * Zero external audio files. Auto-unlocks silently on the first user gesture
 * so it respects browser autoplay policies without any extra UI clutter.
 */

export interface TickSoundEngine {
  readonly unlock: () => void;
  readonly playTick: (isEvenSecond: boolean) => void;
  readonly dispose: () => void;
}

export function createTickSoundEngine(): TickSoundEngine {
  let ctx: AudioContext | null = null;
  let noiseBuffer: AudioBuffer | null = null;
  let disposed = false;

  function ensureContext(): AudioContext | null {
    if (disposed || typeof window === "undefined") return null;

    if (!ctx) {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtor) return null;
      try {
        ctx = new AudioCtor();
      } catch {
        return null;
      }
    }

    return ctx;
  }

  function ensureNoiseBuffer(audioCtx: AudioContext): AudioBuffer {
    if (noiseBuffer) return noiseBuffer;
    const length = Math.floor(audioCtx.sampleRate * 0.042);
    const buffer = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
    const data = buffer.getChannelData(0);

    // Warm filtered micro-transient shaped with a smooth decay
    for (let i = 0; i < length; i += 1) {
      const t = i / length;
      const env = Math.sin(Math.min(1, t * 14) * (Math.PI / 2)) * Math.pow(1 - t, 2.8);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    noiseBuffer = buffer;
    return buffer;
  }

  function unlock(): void {
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
  }

  function playTick(isEvenSecond: boolean): void {
    if (disposed || document.hidden) return;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state !== "running") return;

    const now = audioCtx.currentTime;

    // 1. Warm tonal mechanical escapement body (crisp tick vs slightly deeper tock)
    const osc = audioCtx.createOscillator();
    const oscGain = audioCtx.createGain();
    osc.type = "sine";

    const startFreq = isEvenSecond ? 1180 : 920;
    const endFreq = isEvenSecond ? 420 : 320;
    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + 0.036);

    oscGain.gain.setValueAtTime(0.0001, now);
    oscGain.gain.linearRampToValueAtTime(0.145, now + 0.002);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.046);

    osc.connect(oscGain);
    oscGain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.05);

    // 2. Smooth filtered wood/ceramic click transient
    const noise = audioCtx.createBufferSource();
    noise.buffer = ensureNoiseBuffer(audioCtx);

    const filter = audioCtx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(isEvenSecond ? 2400 : 1850, now);
    filter.Q.setValueAtTime(2.3, now);

    const noiseGain = audioCtx.createGain();
    noiseGain.gain.setValueAtTime(0.11, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.038);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(audioCtx.destination);
    noise.start(now);
    noise.stop(now + 0.044);
  }

  function dispose(): void {
    disposed = true;
    noiseBuffer = null;
    if (ctx) {
      void ctx.close().catch(() => {});
      ctx = null;
    }
  }

  return { unlock, playTick, dispose };
}
