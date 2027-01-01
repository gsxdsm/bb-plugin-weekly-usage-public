// bb-plugin-weekly-usage — backend.
//
// Reads each provider's subscription usage windows from bb (`system.usageLimits`),
// keeps a bounded history of the main weekly window per provider so the app can
// show a trailing-24h burn rate, and serves both through one live RPC read.
// A background service refreshes on an interval and invalidates the read so
// every open composer bar updates.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  providerSchema,
  rpcContract,
  type ProviderUsage,
  type UsageWindow,
} from "./lib/contract";
import {
  computePacing,
  formatDuration,
  PACE_LABEL,
  WEEK_MS,
  type UsageSample,
} from "./lib/pacing";
import { accountProviderId, NO_ACCOUNT } from "./lib/account";
import { fetchGrokUsage, GROK_PROVIDER_ID, type RawProviderUsage } from "./lib/grok";

/** Usage-only provider id → the thread provider whose account it reports. */
const USAGE_ALIASES: Record<string, string> = {
  "grok-build-usage": GROK_PROVIDER_ID,
};

const HISTORY_KEY = "history:v1";
/** Keep one sample per 10 minutes, for 8 days (one full window plus slack). */
const SAMPLE_SPACING_MS = 10 * 60 * 1000;
const HISTORY_RETENTION_MS = WEEK_MS + 24 * 60 * 60 * 1000;
const MAX_SAMPLES = Math.ceil(HISTORY_RETENTION_MS / SAMPLE_SPACING_MS) + 10;

type History = Record<string, UsageSample[]>;

function rawWindow(value: unknown): UsageWindow | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.label !== "string" || typeof record.usedPercent !== "number") return null;
  return {
    label: record.label,
    model: typeof record.model === "string" ? record.model : null,
    kind: typeof record.kind === "string" ? record.kind : null,
    usedPercent: record.usedPercent,
    resetsAt: typeof record.resetsAt === "string" ? record.resetsAt : null,
  };
}

/**
 * Weekly windows: tagged `kind: "weekly"` (Claude Code, Codex), or untagged
 * with a weekly label. Muse Code (bb's provider-muse) reports untagged
 * "Weekly limit" / "5-hour limit" windows, so it relies on the label match.
 */
const isWeekly = (window: UsageWindow) =>
  window.kind === "weekly" || (window.kind === null && /week|7.?day/i.test(window.label));

const ANTIGRAVITY = "acp-antigravity";

function primaryWeekly(providerId: string, windows: UsageWindow[], now: number) {
  const account = windows.find((w) => w.model === null);
  if (account || providerId !== ANTIGRAVITY) return account ?? null;

  // A live reset is needed for the pace marker and weekly history chart.
  const active = windows.filter((w) => w.resetsAt && Date.parse(w.resetsAt) > now);
  const candidates = active.length ? active : [...windows];
  candidates.sort((a, b) => b.usedPercent - a.usedPercent || (a.model ?? "").localeCompare(b.model ?? ""));
  return candidates[0] ?? null;
}

/** `source` is the account (or machine) read, when readings can come from several machines. */
function historyKey(providerId: string, window: UsageWindow, source?: string) {
  if (source !== undefined) return JSON.stringify([providerId, window.model, source]);
  return window.model === null ? providerId : JSON.stringify([providerId, window.model]);
}

function recordSample(samples: UsageSample[], window: UsageWindow, now: number) {
  const start = window.resetsAt ? Date.parse(window.resetsAt) - WEEK_MS : NaN;
  if (Number.isFinite(start)) samples = samples.filter((s) => s.at >= start);
  const last = samples.at(-1);
  // A significant drop also signals a reset when the provider omits its time.
  if (last && window.usedPercent + 5 < last.usedPercent) samples = [];
  if (!last || now - last.at >= SAMPLE_SPACING_MS || samples.length === 0) {
    samples = [...samples, { at: now, usedPercent: window.usedPercent }];
  } else {
    samples = [...samples.slice(0, -1), { at: last.at, usedPercent: window.usedPercent }];
  }
  return samples.filter((s) => now - s.at <= HISTORY_RETENTION_MS).slice(-MAX_SAMPLES);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    barPosition: {
      type: "select",
      label: "Bar position",
      description: "Below: in the strip under the composer by the home indicator, taking no space (falls back to above where there's no such strip, as on desktop). Above: on top of the composer.",
      options: ["below", "above"],
      experimental_optionLabels: { below: "Below composer", above: "Above composer" },
      default: "below",
    },
    showRemaining: {
      type: "boolean",
      label: "Show remaining usage",
      description: "Show remaining allowance instead of used allowance in the bar and details.",
      default: false,
    },
    showProviderIcon: {
      type: "boolean",
      label: "Show provider icon",
      description: "Show the provider's icon at the start of the bar, before \"Week\".",
      default: true,
    },
    pollMinutes: {
      type: "number",
      label: "Refresh interval (minutes)",
      description: "How often to ask providers for fresh usage. Minimum 2.",
      default: 10,
    },
    grokEnabled: {
      type: "boolean",
      label: "Include Grok",
      description: "Read Grok Build's weekly plan usage from Grok itself (its agent's billing method, falling back to `grok usage --json`), since bb doesn't report it.",
      default: true,
    },
    grokPath: {
      type: "string",
      label: "Grok CLI path",
      description: "Leave empty to look in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin and PATH.",
      default: "",
    },
  });
  const { pollMinutes, grokEnabled, grokPath } = await settings.get();
  const pollMs = Math.max(2, Number.isFinite(pollMinutes) ? pollMinutes : 10) * 60_000;

  let cache: { fetchedAt: number; providers: ProviderUsage[] } | null = null;
  let lastError: string | null = null;
  let inflight: Promise<void> | null = null;
  /** Provider ids in bb's last usageLimits reply (for the change log). */
  let lastProviderKeys: string | null = null;
  /**
   * Last successful Grok reading, reused for up to 30 min when a check fails.
   * Kept in plugin storage, not memory, so it also covers the first check
   * after a reload (when a failure was actually seen).
   */
  const GROK_LAST_GOOD_KEY = "grok-last-good:v1";
  const GROK_STALE_OK_MS = 30 * 60_000;

  // The user picks which providers the bar and
  // popup show. Stored as a hide list so a newly connected provider appears
  // without extra setup.
  const HIDDEN_KEY = "hidden-providers:v1";
  async function readHidden(): Promise<string[]> {
    const value = await bb.storage.kv.get<unknown>(HIDDEN_KEY);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  }
  // Hide-list edits are read-modify-write, so run them one at a time: two
  // quick toggles must not both read the same list and drop one change.
  let prefsChain: Promise<unknown> = Promise.resolve();
  function setVisible(providerId: string, visible: boolean): Promise<string[]> {
    const run = prefsChain.then(async () => {
      const hidden = new Set(await readHidden());
      if (visible) hidden.delete(providerId);
      else hidden.add(providerId);
      const next = [...hidden].sort();
      await bb.storage.kv.set(HIDDEN_KEY, next);
      bb.rpc.experimental_invalidate(["prefs"]);
      return next;
    });
    // Keep the chain alive after a failed write; the caller still sees the error.
    prefsChain = run.catch(() => {});
    return run;
  }

  async function readHistory(): Promise<History> {
    return (await bb.storage.kv.get<History>(HISTORY_KEY)) ?? {};
  }

  /**
   * bb reads usage from the server's own machine unless told otherwise. A
   * server without one (bb on a home server, agents on other machines) rejects
   * that read, so ask every connected machine instead. `sources` then names
   * the account behind each reading, so a machine going offline never mixes
   * another account's readings into the same history.
   */
  async function readUsageLimits(refresh: boolean): Promise<{ raw: Record<string, unknown>; sources: Record<string, string> }> {
    const signal = AbortSignal.timeout(45_000);
    try {
      return { raw: { ...(await bb.sdk.system.usageLimits({ refresh, signal })) }, sources: {} };
    } catch (cause) {
      if (!/host daemon is not initialized/i.test(String(cause))) throw cause;
      const hosts = (await bb.sdk.hosts.list({ signal })).filter((host) => host.status === "connected");
      if (hosts.length === 0) throw new Error("No connected machine to read usage from");
      // Desktops first: that's where people sign in.
      const rank = (host: object) => ((host as { kind?: unknown }).kind === "desktop" ? 0 : 1);
      hosts.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
      const reads = await Promise.allSettled(
        hosts.map((host) => bb.sdk.system.usageLimits({ hostId: host.id, refresh, signal })),
      );
      const merged: Record<string, unknown> = {};
      const sources: Record<string, string> = {};
      for (const [index, read] of reads.entries()) {
        if (read.status === "rejected") continue;
        for (const [providerId, value] of Object.entries(read.value)) {
          const known = merged[providerId] as { status?: unknown } | undefined;
          const next = value as { status?: unknown; accountEmail?: unknown } | undefined;
          if (known === undefined || (known.status !== "ok" && next?.status === "ok")) {
            merged[providerId] = value;
            sources[providerId] = typeof next?.accountEmail === "string" ? next.accountEmail : hosts[index]!.id;
          }
        }
      }
      const failed = reads.find((read) => read.status === "rejected");
      if (failed && reads.every((read) => read.status === "rejected")) throw failed.reason;
      return { raw: merged, sources };
    }
  }

  async function fetchUsage(refresh: boolean): Promise<void> {
    // Bounded: a refresh that never settles would block every later refresh
    // (single-flight) and could keep the service from stopping.
    const { raw, sources } = await readUsageLimits(refresh);
    // Log when bb's set of reporting providers changes (seen once: Muse
    // missing from one reply), so a gap can be traced to bb's reply itself.
    const keys = Object.keys(raw).sort().join(",");
    if (lastProviderKeys !== null && keys !== lastProviderKeys) {
      const before = new Set(lastProviderKeys.split(","));
      const after = new Set(keys.split(","));
      const added = [...after].filter((k) => !before.has(k));
      const removed = [...before].filter((k) => !after.has(k));
      bb.log.info(`usageLimits providers changed (refresh=${refresh}): +[${added.join(",")}] -[${removed.join(",")}]`);
    }
    lastProviderKeys = keys;
    // Other usage-only providers that report the same account as a thread
    // provider are folded into it, so it appears once and matches its threads.
    // grok-build-usage (a separate Grok usage plugin) reports the Grok Build
    // account that acp-grok threads use: when it works, it supplies acp-grok's
    // numbers and the plugin's own Grok check is skipped.
    for (const [alias, target] of Object.entries(USAGE_ALIASES)) {
      const aliased = raw[alias] as { status?: unknown } | undefined;
      if (aliased === undefined) continue;
      const current = raw[target] as { status?: unknown } | undefined;
      if (aliased.status === "ok" && current?.status !== "ok") {
        raw[target] = aliased;
        if (sources[alias] !== undefined) sources[target] = sources[alias];
      }
      delete raw[alias];
    }
    // bb has no usage source for Grok; fill it from the Grok CLI unless bb (or
    // an aliased provider above) reports a working one.
    const bbGrok = raw[GROK_PROVIDER_ID] as { status?: unknown } | undefined;
    if (grokEnabled && bbGrok?.status !== "ok") {
      const grok = await fetchGrokUsage(typeof grokPath === "string" ? grokPath : "", (message) => bb.log.warn(message));
      if (grok?.status === "ok") {
        await bb.storage.kv.set(GROK_LAST_GOOD_KEY, { at: Date.now(), value: grok });
        raw[GROK_PROVIDER_ID] = grok;
      } else {
        // One slow or failed Grok check shouldn't blank good numbers until
        // the next poll. (Seen once: a 30s timeout right after two quick
        // reloads; the cause wasn't confirmed.)
        const lastGood = await bb.storage.kv.get<{ at: number; value: RawProviderUsage }>(GROK_LAST_GOOD_KEY);
        if (lastGood && typeof lastGood.at === "number" && Date.now() - lastGood.at < GROK_STALE_OK_MS) {
          raw[GROK_PROVIDER_ID] = lastGood.value;
        } else if (grok !== null) {
          raw[GROK_PROVIDER_ID] = grok;
        }
      }
    }
    const history = await readHistory();
    const now = Date.now();
    const providers: ProviderUsage[] = [];
    for (const [providerId, value] of Object.entries(raw)) {
      const entry = (value ?? {}) as Record<string, unknown>;
      const status = providerSchema.shape.status.safeParse(entry.status);
      if (!status.success) continue;
      const windows = Array.isArray(entry.windows)
        ? entry.windows.map(rawWindow).filter((w): w is UsageWindow => w !== null)
        : [];
      const weeklyWindows = windows.filter(isWeekly);
      const weekly = primaryWeekly(providerId, weeklyWindows, now);
      const scopedWeekly = weeklyWindows.filter((w) => w !== weekly);
      const other = windows.filter((w) => !isWeekly(w));

      // Antigravity has separate quotas for each model family. Keep sampling
      // both so switching the displayed family never splices their graphs.
      const tracked = providerId === ANTIGRAVITY ? weeklyWindows : weekly ? [weekly] : [];
      if (status.data === "ok") {
        for (const window of tracked) {
          const key = historyKey(providerId, window, sources[providerId]);
          history[key] = recordSample(history[key] ?? [], window, now);
        }
      }
      const samples = weekly ? history[historyKey(providerId, weekly, sources[providerId])] ?? [] : [];

      providers.push({
        providerId,
        status: status.data,
        message: typeof entry.message === "string" ? entry.message : null,
        accountEmail: typeof entry.accountEmail === "string" ? entry.accountEmail : null,
        planLabel: typeof entry.planLabel === "string" ? entry.planLabel : null,
        weekly,
        scopedWeekly,
        other,
        history: samples,
      });
    }
    await bb.storage.kv.set(HISTORY_KEY, history);
    cache = { fetchedAt: now, providers };
    lastError = null;
  }

  /** Single-flight fetch; failures are recorded and served, never thrown to readers. */
  // A refresh requested while a cached (non-refresh) read is in flight chains a
  // real provider read after it, so "Refresh" never returns stale numbers.
  let inflightRefresh = false;
  function update(refresh: boolean): Promise<void> {
    if (inflight !== null) {
      if (!refresh || inflightRefresh) return inflight;
      return inflight.then(() => update(true));
    }
    inflightRefresh = refresh;
    inflight = fetchUsage(refresh)
      .catch((cause: unknown) => {
        lastError = cause instanceof Error ? cause.message : String(cause);
        bb.log.warn(`usage fetch failed: ${lastError}`);
      })
      .finally(() => {
        inflight = null;
        inflightRefresh = false;
        bb.rpc.experimental_invalidate(["usage"]);
      });
    return inflight;
  }

  async function snapshot() {
    // Not after a failure: each one invalidates this read, so retrying here
    // would make every open client refetch in a loop. The poller retries.
    if (cache === null && lastError === null) await update(false);
    return {
      fetchedAt: cache?.fetchedAt ?? null,
      error: lastError,
      providers: cache?.providers ?? [],
      hiddenProviders: await readHidden(),
    };
  }

  bb.rpc.register(rpcContract, {
    display_set: async ({ showRemaining }) => {
      await settings.experimental_set({ showRemaining });
      return { ok: true };
    },
    usage_snapshot: () => snapshot(),
    usage_refresh: async () => {
      await update(true);
      return { ok: lastError === null };
    },
    providers_set_visible: async ({ providerId, visible }) => ({
      hiddenProviders: await setVisible(providerId, visible),
    }),
  });

  bb.background.service("usage-poller", {
    async start(signal) {
      // Resolves at once when the service is stopped (reload/disable/shutdown).
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      while (!signal.aborted) {
        // A refresh can take up to ~30s (Grok's agent check), so race it
        // against the stop signal: bb fails a reload whose service doesn't
        // stop promptly. An abandoned refresh still settles on its own.
        await Promise.race([update(true), aborted]);
        if (signal.aborted) break;
        await new Promise<void>((resolve) => {
          // Retry a failure sooner, e.g. machines still connecting after a restart.
          const timer = setTimeout(resolve, lastError === null ? pollMs : Math.min(pollMs, 60_000));
          void aborted.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  });

  const pct = (value: number | null) => (value === null ? "—" : `${Math.round(value)}%`);

  function describe(provider: ProviderUsage, now: number): string {
    const head = `${provider.providerId}${provider.planLabel ? ` (${provider.planLabel})` : ""}`;
    if (provider.status !== "ok") return `${head}: ${provider.status}${provider.message ? ` — ${provider.message}` : ""}`;
    if (provider.weekly === null) return `${head}: no weekly limit reported`;
    const scope = provider.weekly.model ? ` (${provider.weekly.model})` : "";
    const p = computePacing({ ...provider.weekly, nowMs: now, history: provider.history });
    const lines = [
      `${head}${scope}: ${pct(p.usedPercent)} of weekly limit used, ${PACE_LABEL[p.status]} (expected ${pct(p.expectedPercent)})`,
      p.msUntilReset === null ? null : `  resets in ${formatDuration(p.msUntilReset)}`,
      p.projectedPercent === null ? null : `  projected at reset: ${pct(p.projectedPercent)} (week average)`,
      p.recentProjectedPercent === null ? null : `  projected at reset: ${pct(p.recentProjectedPercent)} (last 24h rate, ${pct(p.last24hPercent)}/day)`,
      p.runOutAtMs === null ? null : `  runs out in ${formatDuration(p.runOutAtMs - now)} at this rate`,
      p.dailyBudgetPercent === null ? null : `  budget: ${pct(p.dailyBudgetPercent)}/day to finish the week at 100%`,
      ...provider.scopedWeekly.map((w) => `  ${w.label} weekly: ${pct(w.usedPercent)}`),
    ];
    return lines.filter((line): line is string => line !== null).join("\n");
  }

  const USAGE = [
    "Usage:",
    "  bb weekly-usage show [--thread <id>] [--all] [--refresh] [--json]",
    "  bb weekly-usage providers [--json]",
    "  bb weekly-usage show-provider <provider-id>",
    "  bb weekly-usage hide-provider <provider-id>",
  ].join("\n");

  bb.cli.register({
    name: "weekly-usage",
    summary: "Show weekly subscription usage and pacing per provider",
    commands: [
      {
        name: "show",
        summary: "Show weekly usage and pacing (visible providers, or one thread's provider)",
        usage: "bb weekly-usage show [--thread <id>] [--all] [--refresh] [--json]",
      },
      { name: "providers", summary: "List providers and whether the bar shows them", usage: "bb weekly-usage providers [--json]" },
      { name: "show-provider", summary: "Show a provider in the bar and details", usage: "bb weekly-usage show-provider <provider-id>" },
      { name: "hide-provider", summary: "Hide a provider from the bar and details", usage: "bb weekly-usage hide-provider <provider-id>" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const threadFlag = argv.indexOf("--thread");
      const threadId = threadFlag >= 0 ? argv[threadFlag + 1] : undefined;
      if (threadFlag >= 0 && (threadId === undefined || threadId.startsWith("--"))) {
        return { exitCode: 1, stderr: USAGE };
      }
      const positional = argv.filter((arg, i) => !arg.startsWith("--") && !(threadFlag >= 0 && i === threadFlag + 1));
      const [command = "show", target] = positional;
      const now = Date.now();

      if (command === "show-provider" || command === "hide-provider") {
        if (target === undefined) return { exitCode: 1, stderr: USAGE };
        const hidden = await setVisible(target, command === "show-provider");
        return { exitCode: 0, stdout: json ? JSON.stringify({ hiddenProviders: hidden }) : `${target}: ${command === "show-provider" ? "shown" : "hidden"}` };
      }

      if (argv.includes("--refresh")) await update(true);
      const snap = await snapshot();
      const hidden = new Set(snap.hiddenProviders);

      if (command === "providers") {
        const rows = snap.providers.map((p) => ({ providerId: p.providerId, status: p.status, visible: !hidden.has(p.providerId), hasWeekly: p.weekly !== null }));
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify(rows)
            : rows.map((r) => `${r.visible ? "[shown] " : "[hidden]"} ${r.providerId}  (${r.status}${r.hasWeekly ? ", weekly limit" : ""})`).join("\n"),
        };
      }
      if (command !== "show") return { exitCode: 1, stderr: USAGE };

      let selected = snap.providers.filter((p) => argv.includes("--all") || !hidden.has(p.providerId));
      let threadProviderId: string | null = null;
      let usageProviderId: string | null = null;
      if (threadId !== undefined) {
        // Same lookup the app uses as its fallback: the thread's own providerId.
        const thread = await bb.sdk.threads.get({ threadId });
        threadProviderId = thread.providerId;
        // A harness is billed to whoever serves its model.
        const options = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
        usageProviderId = accountProviderId(threadProviderId, options?.model);
        selected = snap.providers.filter((p) => p.providerId === usageProviderId);
      }
      if (json) {
        const out = selected.map((p) => ({
          providerId: p.providerId,
          status: p.status,
          visible: !hidden.has(p.providerId),
          planLabel: p.planLabel,
          weekly: p.weekly,
          scopedWeekly: p.scopedWeekly,
          pacing: p.weekly ? computePacing({ ...p.weekly, nowMs: now, history: p.history }) : null,
        }));
        return { exitCode: 0, stdout: JSON.stringify({ fetchedAt: snap.fetchedAt, error: snap.error, threadProviderId, usageProviderId, providers: out }) };
      }
      const body = selected.filter((p) => p.status !== "not_installed").map((p) => describe(p, now));
      if (threadId !== undefined) {
        const billed = usageProviderId !== threadProviderId && usageProviderId !== NO_ACCOUNT ? `, using ${usageProviderId}'s subscription` : "";
        body.unshift(`thread ${threadId} runs on ${threadProviderId}${billed}${hidden.has(usageProviderId ?? "") ? " (hidden from the bar)" : ""}`);
        if (selected.length === 0) body.push("That provider reports no usage limits.");
      }
      if (snap.error) body.push(`(last refresh failed: ${snap.error})`);
      return { exitCode: 0, stdout: body.length === 0 ? "No visible provider reports usage." : body.join("\n\n") };
    },
  });

  bb.log.info(`loaded; polling every ${pollMs / 60_000} min`);
}
