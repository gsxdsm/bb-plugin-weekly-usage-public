// Pure pacing math shared by the server (CLI output) and the app (bar + popup).
// No imports, no clock reads: every function takes `nowMs` so it is testable.

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One usage sample of a provider's main weekly window. */
export interface UsageSample {
  at: number;
  usedPercent: number;
}

export type PaceStatus = "under" | "on-pace" | "ahead" | "way-ahead" | "unknown";

export interface Pacing {
  usedPercent: number;
  /** Where linear pace says usage should be right now (0–100), or null without a reset time. */
  expectedPercent: number | null;
  /** usedPercent − expectedPercent; positive means burning faster than pace. */
  deltaPercent: number | null;
  status: PaceStatus;
  /** Fraction of the weekly window already elapsed (0–1). */
  elapsedFraction: number | null;
  /** Projected usage at reset if the week-to-date average rate continues. */
  projectedPercent: number | null;
  /** When the week-to-date average rate would hit 100%, if before reset. */
  runOutAtMs: number | null;
  resetsAtMs: number | null;
  msUntilReset: number | null;
  /** Percent per remaining day that would land exactly at 100% at reset. */
  dailyBudgetPercent: number | null;
  /** Usage over the trailing 24h from recorded samples, or null without enough history. */
  last24hPercent: number | null;
  /** Projected usage at reset if the trailing-24h rate continues. */
  recentProjectedPercent: number | null;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

function paceStatus(delta: number | null): PaceStatus {
  if (delta === null) return "unknown";
  if (delta > 20) return "way-ahead";
  if (delta > 7) return "ahead";
  if (delta < -7) return "under";
  return "on-pace";
}

/** Usage at (or just before) `targetMs`, read from samples sorted by time. */
function sampleAt(samples: readonly UsageSample[], targetMs: number): UsageSample | null {
  let best: UsageSample | null = null;
  for (const sample of samples) {
    if (sample.at <= targetMs) best = sample;
    else break;
  }
  return best;
}

export function computePacing(input: {
  usedPercent: number;
  resetsAt: string | null;
  nowMs: number;
  history?: readonly UsageSample[];
}): Pacing {
  const used = clamp(input.usedPercent, 0, 100);
  const parsedReset = input.resetsAt === null ? Number.NaN : Date.parse(input.resetsAt);
  const resetsAtMs = Number.isFinite(parsedReset) ? parsedReset : null;
  const base: Pacing = {
    usedPercent: used,
    expectedPercent: null,
    deltaPercent: null,
    status: "unknown",
    elapsedFraction: null,
    projectedPercent: null,
    runOutAtMs: null,
    resetsAtMs,
    msUntilReset: null,
    dailyBudgetPercent: null,
    last24hPercent: null,
    recentProjectedPercent: null,
  };
  if (resetsAtMs === null) return base;

  const startMs = resetsAtMs - WEEK_MS;
  const msUntilReset = Math.max(0, resetsAtMs - input.nowMs);
  const elapsedMs = clamp(input.nowMs - startMs, 0, WEEK_MS);
  const elapsedFraction = elapsedMs / WEEK_MS;
  const expected = elapsedFraction * 100;
  const delta = used - expected;
  const daysLeft = msUntilReset / DAY_MS;

  // Week-to-date average projection is noisy in the first hours, so wait
  // until 2% of the week (~3.4h) has elapsed before projecting.
  const projected = elapsedFraction >= 0.02 ? used / elapsedFraction : null;
  const runOutAtMs =
    used > 0 && projected !== null && projected > 100
      ? startMs + elapsedMs * (100 / used)
      : null;

  // Trailing-24h rate from recorded samples within the current window only.
  const samples = [...(input.history ?? [])]
    .filter((sample) => sample.at >= startMs && sample.at <= input.nowMs)
    .sort((a, b) => a.at - b.at);
  let last24h: number | null = null;
  let recentProjected: number | null = null;
  const anchor = sampleAt(samples, input.nowMs - DAY_MS) ?? samples[0] ?? null;
  if (anchor !== null && input.nowMs - anchor.at >= 3 * 60 * 60 * 1000) {
    const spanMs = input.nowMs - anchor.at;
    const gained = Math.max(0, used - anchor.usedPercent);
    last24h = (gained / spanMs) * DAY_MS;
    recentProjected = used + last24h * daysLeft;
  }

  return {
    ...base,
    expectedPercent: expected,
    deltaPercent: delta,
    status: paceStatus(delta),
    elapsedFraction,
    projectedPercent: projected,
    runOutAtMs: runOutAtMs !== null && runOutAtMs < resetsAtMs ? runOutAtMs : null,
    msUntilReset,
    dailyBudgetPercent: daysLeft > 0 ? Math.max(0, 100 - used) / Math.max(daysLeft, 1 / 24) : null,
    last24hPercent: last24h,
    recentProjectedPercent: recentProjected,
  };
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export const PACE_LABEL: Record<PaceStatus, string> = {
  under: "under pace",
  "on-pace": "on pace",
  ahead: "ahead of pace",
  "way-ahead": "well ahead of pace",
  unknown: "pace unknown",
};

type ToneInput = Pick<Pacing, "usedPercent" | "status"> & Partial<Pick<Pacing, "deltaPercent">>;

/** The colour for pace alone: at or below even pace is green, even within "on pace". */
export function paceTone(p: Omit<ToneInput, "usedPercent">): PaceStatus {
  const delta = p.deltaPercent ?? null;
  return p.status === "on-pace" && delta !== null && delta <= 0 ? "under" : p.status;
}

/** Severity by absolute usage too: 90%+ is red whatever the pace. */
export function toneFor(p: ToneInput): PaceStatus {
  if (p.usedPercent >= 90) return "way-ahead";
  if (p.usedPercent >= 75 && p.status !== "under") return "ahead";
  return paceTone(p);
}

/** Chart-only data. Never pass the estimated interval to pacing or storage. */
export function chartHistory(providerId: string, history: readonly UsageSample[], reset: number, now: number, usedPercent: number) {
  const start = reset - WEEK_MS;
  if (now < start || now >= reset) return null;
  const points = history.filter(s => s.at >= start && s.at <= now).sort((a, b) => a.at - b.at);
  const antigravity = providerId === "acp-antigravity";
  if (!antigravity && points.length < 2) return null;
  if (points.length === 0) points.push({ at: now, usedPercent });
  return { start, points, estimated: antigravity && points[0].at > start };
}
