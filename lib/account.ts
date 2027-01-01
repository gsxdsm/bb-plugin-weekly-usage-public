/**
 * Which subscription a harness's model draws from.
 *
 * Pi, OpenCode and the bb harness run other vendors' models, and the model id's
 * route ("anthropic/claude-…") says whose. Every other provider is its own.
 */
const HARNESSES = new Set(["pi", "bb-harness", "bb--bots", "acp-omp", "acp-opencode", "opencode"]);
const OPENCODE = new Set(["acp-opencode", "opencode"]);

const ROUTES: Record<string, string> = {
  anthropic: "claude-code",
  "pi-claude-cli": "claude-code",
  "openai-codex": "codex",
  "google-ai-ultra": "acp-antigravity",
  "opencode-go": "acp-opencode",
};

/** A route with no subscription usage to show (an API key, a gateway, a local model). */
export const NO_ACCOUNT = "none";

export const isHarness = (providerId: string): boolean => HARNESSES.has(providerId);

/** The provider whose usage applies. Without a routed model id, the provider itself. */
export function accountProviderId(providerId: string, model: string | null | undefined): string {
  if (!isHarness(providerId) || !model?.includes("/")) return providerId;
  const route = model.slice(0, model.indexOf("/"));
  // OpenCode signs in to ChatGPT under "openai"; elsewhere that route is an API key.
  if (route === "openai" && OPENCODE.has(providerId)) return "codex";
  return Object.hasOwn(ROUTES, route) ? ROUTES[route]! : NO_ACCOUNT;
}
