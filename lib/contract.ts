// RPC contract shared by server.ts and app.tsx. Imports only zod at run time:
// Git installs skip devDependencies, so the app bundle can't resolve the SDK.
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const windowSchema = z.object({
  label: z.string(),
  model: z.string().nullable(),
  kind: z.string().nullable(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});
export type UsageWindow = z.infer<typeof windowSchema>;

export const providerSchema = z.object({
  providerId: z.string(),
  status: z.enum(["ok", "not_installed", "unauthenticated", "expired", "error"]),
  message: z.string().nullable(),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
  /** Primary weekly limit. Antigravity can supply a model family instead of an account limit. */
  weekly: windowSchema.nullable(),
  /** Additional model-scoped weekly limits (for example a separate Opus allowance). */
  scopedWeekly: z.array(windowSchema),
  /** Every other window (5-hour session, daily, custom). */
  other: z.array(windowSchema),
  history: z.array(z.object({ at: z.number(), usedPercent: z.number() })),
});
export type ProviderUsage = z.infer<typeof providerSchema>;

export const rpcContract = {
  display_set: {
    input: z.object({ showRemaining: z.boolean() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  usage_snapshot: {
    input: z.object({}).strict(),
    output: z.object({
      fetchedAt: z.number().nullable(),
      error: z.string().nullable(),
      providers: z.array(providerSchema),
      /** Provider ids the user chose to hide. A hide list, so new providers show by default. */
      hiddenProviders: z.array(z.string()),
    }),
    tags: () => ["usage", "prefs"],
  },
  usage_refresh: {
    input: z.object({}).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  providers_set_visible: {
    input: z.object({ providerId: z.string().min(1).max(100), visible: z.boolean() }).strict(),
    output: z.object({ hiddenProviders: z.array(z.string()) }),
  },
} satisfies PluginRpcContract;
