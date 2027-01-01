import type { ProviderUsage } from "./contract";

const hasWeekly = (p: ProviderUsage) => p.status === "ok" && p.weekly !== null;

/**
 * Which provider the bar shows.
 * A thread composer shows only its thread's provider, never a different one;
 * nothing when that provider is hidden or reports no weekly limit.
 * A new-thread composer does the same for the provider picked in it, and shows
 * the most-used visible provider only while bb reports no pick.
 */
export function barProvider(
  providers: readonly ProviderUsage[],
  hidden: ReadonlySet<string>,
  thread: { threadId: string | null; providerId: string | null },
): ProviderUsage | null {
  const visible = providers.filter((p) => hasWeekly(p) && !hidden.has(p.providerId));
  if (thread.providerId !== null) return visible.find((p) => p.providerId === thread.providerId) ?? null;
  if (thread.threadId !== null) return null;
  return [...visible].sort((a, b) => (b.weekly?.usedPercent ?? 0) - (a.weekly?.usedPercent ?? 0))[0] ?? null;
}
