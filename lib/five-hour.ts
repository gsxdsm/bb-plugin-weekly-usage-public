import type { ProviderUsage, UsageWindow } from "./contract";
import type { PaceStatus } from "./pacing";

const FIVE_HOUR_LABEL = /(?:^|[^\d.,])5[\s\-‐-–]*(?:h|hrs?|hours?)\b|\bfive[\s\-‐-–]*hours?\b|\bcurrent session\b/i;
const LONGER_WINDOW = /\b(?:days?|daily|weeks?|weekly|months?|monthly)\b/i;

/** The provider's tag decides; without a telling one (null, "custom"), the label does. */
export function isFiveHour(window: Pick<UsageWindow, "kind" | "label">): boolean {
  if (window.kind === "five-hour") return true;
  if (window.kind !== null && LONGER_WINDOW.test(window.kind)) return false;
  return FIVE_HOUR_LABEL.test(window.label) && !LONGER_WINDOW.test(window.label);
}

/**
 * The 5-hour window to feature: the one for the same model as the weekly limit
 * shown, otherwise the one with least left. Null when none is reported.
 */
export function mainFiveHour(provider: Pick<ProviderUsage, "weekly" | "other">): UsageWindow | null {
  const windows = provider.other.filter(isFiveHour);
  const { weekly } = provider;
  const sameModel = weekly === null ? [] : windows.filter((w) => w.model === weekly.model);
  const candidates = sameModel.length > 0 ? sameModel : windows;
  return candidates.reduce<UsageWindow | null>(
    (least, w) => (least === null || w.usedPercent > least.usedPercent ? w : least),
    null,
  );
}

export interface FiveHourReading {
  /** Whole percent left, 0 to 100. Null once the reset has passed: the reading is out of date. */
  left: number | null;
  tone: PaceStatus;
  resetsAtMs: number | null;
}

export function fiveHourReading(window: Pick<UsageWindow, "usedPercent" | "resetsAt">, nowMs: number): FiveHourReading {
  const parsed = window.resetsAt === null ? Number.NaN : Date.parse(window.resetsAt);
  const resetsAtMs = Number.isFinite(parsed) ? parsed : null;
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return { left: null, tone: "unknown", resetsAtMs };
  // Rounded first, so the colour always agrees with the number shown.
  const left = Math.round(Math.min(100, Math.max(0, 100 - window.usedPercent)));
  return { left, tone: left <= 10 ? "way-ahead" : left <= 25 ? "ahead" : "on-pace", resetsAtMs };
}
