// Grok Build usage source.
//
// bb reports usage for Claude and Codex itself but not for Grok, so the plugin
// asks Grok directly. Primary route: start Grok's ACP agent (`grok agent stdio`,
// the same process bb runs for Grok threads), do the ACP handshake, and call
// its `_x.ai/billing` extension method. Grok fetches the numbers with its own
// sign-in, so the plugin never reads or sends Grok credentials. The method is
// undocumented and may change; when it fails we fall back to `grok usage
// --json`, which Grok documents but only answers on its "daemon route".
//
// The JSON shape is undocumented, so `parseGrokUsage` reads it leniently: it
// collects every object carrying a percentage (or used + limit) and an optional
// reset time and label. Pure and synchronous so it can be tested on its own.
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";

/** bb's provider id for Grok Build threads; the bar matches threads on it. */
export const GROK_PROVIDER_ID = "acp-grok";

const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** Same shape bb's `system.usageLimits` returns per provider. */
export interface RawProviderUsage {
  status: "ok" | "not_installed" | "unauthenticated" | "expired" | "error";
  message?: string;
  accountEmail?: string | null;
  planLabel?: string | null;
  windows?: {
    label: string;
    kind: string | null;
    model: string | null;
    usedPercent: number;
    resetsAt: string | null;
  }[];
}

const PERCENT_KEYS = ["usedPercent", "used_percent", "percentUsed", "percent_used", "usagePercent", "usage_percent", "percent", "percentage"];
const FRACTION_KEYS = ["utilization", "usedFraction", "used_fraction", "fraction"];
const USED_KEYS = ["used", "usage", "consumed", "spent", "usedCredits", "used_credits"];
const LIMIT_KEYS = ["limit", "total", "max", "allowance", "quota", "limitCredits", "limit_credits"];
const RESET_KEYS = ["resetsAt", "resets_at", "resetAt", "reset_at", "resetTime", "reset_time", "renewsAt", "renews_at", "periodEnd", "period_end"];
const LABEL_KEYS = ["label", "name", "title", "window", "period", "interval", "kind", "type"];
const WINDOW_SECONDS_KEYS = ["windowSeconds", "window_seconds", "limitWindowSeconds", "limit_window_seconds", "periodSeconds", "period_seconds"];

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : null;

function pick<T>(record: Record<string, unknown>, keys: readonly string[], read: (v: unknown) => T | null): T | null {
  for (const key of keys) {
    if (key in record) {
      const value = read(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function toIso(value: unknown): string | null {
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const n = num(value);
  if (n === null || n <= 0) return null;
  // Epoch seconds vs milliseconds.
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

function percentOf(record: Record<string, unknown>): number | null {
  const percent = pick(record, PERCENT_KEYS, num);
  if (percent !== null) return percent;
  const fraction = pick(record, FRACTION_KEYS, num);
  if (fraction !== null) return fraction <= 1 ? fraction * 100 : fraction;
  const used = pick(record, USED_KEYS, num);
  const limit = pick(record, LIMIT_KEYS, num);
  if (used !== null && limit !== null && limit > 0) return (used / limit) * 100;
  return null;
}

/** Parse `grok usage --json` stdout into bb's usage shape, or null if no window is recognisable. */
export function parseGrokUsage(stdout: string): RawProviderUsage | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  const windows: NonNullable<RawProviderUsage["windows"]> = [];
  let planLabel: string | null = null;
  let accountEmail: string | null = null;

  const visit = (value: unknown, path: string, depth: number) => {
    if (depth > 6 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${path}[${i}]`, depth + 1));
      return;
    }
    const record = value as Record<string, unknown>;
    planLabel ??= pick(record, ["planLabel", "plan_label", "plan", "planName", "plan_name", "tier", "subscription"], (v) => (typeof v === "string" && v.trim() ? v : null));
    accountEmail ??= pick(record, ["email", "accountEmail", "account_email"], (v) => (typeof v === "string" && v.includes("@") ? v : null));

    const percent = percentOf(record);
    if (percent !== null) {
      const rawLabel = pick(record, LABEL_KEYS, (v) => (typeof v === "string" && v.trim() ? v : null));
      const leaf = path.split(/[.[\]]/).filter(Boolean).at(-1) ?? "";
      const label = rawLabel ?? (leaf && !/^\d+$/.test(leaf) ? leaf : "Usage limit");
      const seconds = pick(record, WINDOW_SECONDS_KEYS, num);
      const text = `${label} ${leaf}`;
      const kind =
        seconds === WEEK_SECONDS || /week|7.?d(ay)?|seven.?day/i.test(text)
          ? "weekly"
          : seconds === 18_000 || /5.?h(our)?|five.?hour|session/i.test(text)
            ? "five-hour"
            : seconds === 86_400 || /\bday|daily|24.?h/i.test(text)
              ? "daily"
              : /month/i.test(text)
                ? "monthly"
                : null;
      windows.push({
        label: humanLabel(label, kind),
        kind,
        model: pick(record, ["model", "modelId", "model_id"], (v) => (typeof v === "string" && v.trim() ? v : null)),
        usedPercent: Math.min(100, Math.max(0, percent)),
        resetsAt: pick(record, RESET_KEYS, toIso),
      });
      return; // A window's own children are its details, not more windows.
    }
    for (const [key, child] of Object.entries(record)) visit(child, path ? `${path}.${key}` : key, depth + 1);
  };
  visit(data, "", 0);

  if (windows.length === 0) return null;
  // One plan-wide limit with no recognisable period is Grok's main allowance;
  // label it so the details popup reads well, but don't invent a weekly kind.
  return { status: "ok", planLabel, accountEmail, windows };
}

function humanLabel(label: string, kind: string | null): string {
  if (kind === "weekly" && !/limit/i.test(label)) return "Weekly limit";
  if (kind === "five-hour" && !/session|limit/i.test(label)) return "Current session";
  const spaced = label.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Map a failed `grok usage` run to a status bb's UI already understands. */
export function classifyGrokFailure(stderr: string, stdout: string): RawProviderUsage {
  const text = `${stderr}\n${stdout}`.trim();
  if (/managed by your team/i.test(text)) {
    return { status: "error", message: "Usage limits are managed by your team." };
  }
  if (/not signed in|sign in|log ?in/i.test(text)) {
    return { status: "unauthenticated", message: "Run `grok login` to sign in." };
  }
  if (/can't show your plan's usage here|run \/usage inside grok/i.test(text)) {
    return {
      status: "error",
      message: "Grok only reports plan usage on its daemon route. Run /usage inside grok for now.",
    };
  }
  if (/background service can't report usage/i.test(text)) {
    return { status: "error", message: "Grok's background service is too old to report usage. Run `grok update`." };
  }
  const firstLine = text.split("\n").find((line) => line.trim() !== "") ?? "grok usage failed";
  return { status: "error", message: firstLine.replace(/^Error:\s*/i, "").slice(0, 200) };
}

/** Where `grok` usually lives; bb's server PATH often lacks ~/.local/bin. */
export function grokCandidates(configured: string): string[] {
  const home = homedir();
  const list = [configured.trim(), join(home, ".local/bin/grok"), "/opt/homebrew/bin/grok", "/usr/local/bin/grok", "grok"];
  return [...new Set(list.filter((p) => p !== ""))];
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

function run(binary: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env, NO_COLOR: "1" } }, (error, stdout, stderr) => {
      const err = error as (NodeJS.ErrnoException & { code?: string | number; killed?: boolean }) | null;
      resolve({
        code: err === null ? 0 : typeof err.code === "number" ? err.code : 1,
        stdout: String(stdout),
        stderr: String(stderr) + (err !== null && err.killed ? "\ngrok usage timed out" : ""),
        missing: err?.code === "ENOENT",
      });
    });
  });
}

/**
 * Ask the Grok CLI for plan usage. Returns null when Grok isn't installed, so
 * the caller can leave Grok out entirely.
 */
export async function fetchGrokUsage(
  configuredPath: string,
  log: (message: string) => void,
): Promise<RawProviderUsage | null> {
  for (const binary of grokCandidates(configuredPath)) {
    const billing = await callGrokBilling(binary, 30_000);
    if (billing.missing) continue;
    if (billing.result !== undefined) {
      const parsed = parseGrokBilling(billing.result);
      if (parsed !== null) return parsed;
      log(`_x.ai/billing returned an unrecognised shape: ${JSON.stringify(billing.result).slice(0, 400)}`);
    } else if (billing.error !== undefined) {
      log(`_x.ai/billing failed, falling back to grok usage --json: ${billing.error.slice(0, 300)}`);
    }

    const result = await run(binary, ["usage", "--json"], 20_000);
    if (result.missing) continue;
    if (result.code === 0) {
      if (/managed by your team/i.test(result.stdout)) return classifyGrokFailure("", result.stdout);
      const parsed = parseGrokUsage(result.stdout);
      if (parsed !== null) return parsed;
      log(`grok usage --json printed an unrecognised shape: ${result.stdout.slice(0, 400)}`);
      return { status: "error", message: "Grok's usage output wasn't recognised. See the plugin log." };
    }
    return classifyGrokFailure(result.stderr, result.stdout);
  }
  return null;
}

const PERIOD_KIND: Record<string, string> = {
  USAGE_PERIOD_TYPE_WEEKLY: "weekly",
  USAGE_PERIOD_TYPE_DAILY: "daily",
  USAGE_PERIOD_TYPE_MONTHLY: "monthly",
};

/**
 * Parse the `_x.ai/billing` result. Observed shape (2026-11):
 * `{ config: { creditUsagePercent: 1.0, currentPeriod: { type:
 * "USAGE_PERIOD_TYPE_WEEKLY", start, end }, ... }, subscription_tier:
 * "SuperGrok Heavy" }`. `creditUsagePercent` is a percentage (0–100), not a
 * fraction: 1.0 matched 1% in grok's own /usage (confirmed 2026-11-13). The
 * period end is the reset time.
 */
export function parseGrokBilling(result: unknown): RawProviderUsage | null {
  if (typeof result !== "object" || result === null) return null;
  const root = result as Record<string, unknown>;
  const config = (typeof root.config === "object" && root.config !== null ? root.config : root) as Record<string, unknown>;
  const percent = num(config.creditUsagePercent);
  if (percent === null) return null;
  const period = (typeof config.currentPeriod === "object" && config.currentPeriod !== null ? config.currentPeriod : {}) as Record<string, unknown>;
  const periodType = typeof period.type === "string" ? period.type : "";
  const startIso = toIso(period.start ?? config.billingPeriodStart);
  const endIso = toIso(period.end ?? config.billingPeriodEnd);
  // Classify by the declared type, else by the period's length.
  let kind: string | null = PERIOD_KIND[periodType] ?? null;
  if (kind === null && startIso !== null && endIso !== null) {
    const days = (Date.parse(endIso) - Date.parse(startIso)) / 86_400_000;
    kind = Math.abs(days - 7) < 0.1 ? "weekly" : Math.abs(days - 1) < 0.1 ? "daily" : null;
  }
  const tier = typeof root.subscription_tier === "string" ? root.subscription_tier : typeof root.subscriptionTier === "string" ? root.subscriptionTier : null;
  return {
    status: "ok",
    planLabel: tier,
    accountEmail: null,
    windows: [
      {
        label: kind === "weekly" ? "Weekly limit" : kind === "daily" ? "Daily limit" : kind === "monthly" ? "Monthly limit" : "Usage limit",
        kind,
        model: null,
        usedPercent: Math.min(100, Math.max(0, percent)),
        resetsAt: endIso,
      },
    ],
  };
}

interface BillingCall {
  missing: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Start `grok agent stdio`, initialize ACP, call `_x.ai/billing`, then stop the
 * process. Requests the agent sends us are answered with null. Always settles
 * within `timeoutMs` and never leaves the process running.
 */
function callGrokBilling(binary: string, timeoutMs: number): Promise<BillingCall> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    const child = spawn(binary, ["agent", "stdio"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
    const finish = (outcome: BillingCall) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3_000).unref();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ missing: false, error: `timed out after ${timeoutMs / 1000}s${stderr ? `: ${stderr.slice(-200)}` : ""}` }), timeoutMs);
    child.on("error", (error: NodeJS.ErrnoException) => finish({ missing: error.code === "ENOENT", error: error.message }));
    child.on("exit", (code) => finish({ missing: false, error: `grok agent exited (${code})${stderr ? `: ${stderr.slice(-200)}` : ""}` }));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    const send = (message: object) => {
      if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.stdin.on("error", () => {});

    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      let message: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown; data?: unknown } };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof message.method === "string") {
        if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: null });
        return;
      }
      if (message.id === 1) {
        if (message.error) return finish({ missing: false, error: `initialize: ${String(message.error.message)}` });
        send({ jsonrpc: "2.0", id: 2, method: "_x.ai/billing", params: {} });
      } else if (message.id === 2) {
        if (message.error) {
          const detail = message.error.data ?? message.error.message;
          return finish({ missing: false, error: typeof detail === "string" ? detail : JSON.stringify(detail) });
        }
        finish({ missing: false, result: message.result });
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    });
  });
}
