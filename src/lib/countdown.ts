/**
 * Pure countdown timing & formatting utilities.
 * Target: January 1, 2027, 12:00:00 AM IST (UTC+05:30) -> 2026-12-31T18:30:00.000Z
 */

export const TARGET_ISO_IST = "2027-01-01T00:00:00+05:30";
export const TARGET_TIMESTAMP_MS = Date.UTC(2026, 11, 31, 18, 30, 0);

export interface ExtrusionSlice {
  readonly z: number;
  readonly color: string;
}

export const EXTRUSION_SLICES: readonly ExtrusionSlice[] = [
  { z: 12.2, color: "#323a46" }, // subtle dark steel bevel rim
  { z: 10.6, color: "#1d222a" },
  { z: 8.8, color: "#151920" },
  { z: 7.0, color: "#111419" },
  { z: 5.2, color: "#0e1015" },
  { z: 3.4, color: "#0b0d11" },
  { z: 1.6, color: "#090a0e" },
  { z: -0.2, color: "#07080b" },
  { z: -2.0, color: "#060709" },
  { z: -3.8, color: "#050608" },
  { z: -5.6, color: "#040507" },
  { z: -7.4, color: "#030405" },
  { z: -9.2, color: "#020304" },
  { z: -11.0, color: "#020203" },
] as const;

export const FRONT_FACE_Z = 14;
export const AMBIENT_SHADOW_Z = -46;
export const CONTACT_SHADOW_Z = -28;

export function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatRemaining(remainingMs: number): string {
  if (remainingMs <= 0) {
    return "00:00:00";
  }

  const totalSeconds = Math.ceil(remainingMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return `${pad2(days)}:${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }

  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

export function getStructurePattern(formatted: string): string {
  return formatted.replace(/\d/g, "#");
}

export function getDepthScale(viewportWidth: number): number {
  if (viewportWidth <= 420) return 0.56;
  if (viewportWidth <= 768) return 0.78;
  return 1;
}

export function getAriaCountdownLabel(formatted: string): string {
  if (formatted === "00:00:00") {
    return "January 1, 2027, 12:00 AM IST reached";
  }
  return `${formatted} remaining until January 1, 2027, 12:00 AM IST`;
}

export function getNextTickDelayMs(remainingMs: number): number {
  // +14ms guard ensures we land cleanly after the exact wall-clock boundary
  return Math.max(16, Math.min(1050, (remainingMs % 1000) + 14));
}
