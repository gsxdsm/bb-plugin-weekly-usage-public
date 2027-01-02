Keep an eye on your weekly subscription limit without leaving the chat.

## What you get

- A slim **weekly usage bar** for the provider that
  thread runs on (on the new-thread screen, the provider picked in the
  composer): % used, a tick where even pacing says you should be, and the
  time until reset. When the provider reports a 5-hour limit, a small ring around
  the provider logo shows how much of it is left. On a phone it sits in the strip below the composer by the
  home indicator, so it takes no space; on desktop it sits above the composer.
  It is green
  while you are under or on pace (up to 7 points over even pace), amber when you
  are ahead of pace and red when you are well ahead. Near the limit it turns amber from 75% used
  (unless you are under pace) and red from 90%.
- **Pi, OpenCode and the bb harness** run other vendors' models, so they show the
  subscription the model draws from: `anthropic/…` is Claude Code,
  `openai-codex/…` (or `openai/…` in OpenCode) is Codex, `google-ai-ultra/…` is
  Antigravity and `opencode-go/…` is OpenCode. Other routes, such as API keys,
  gateways and local models, show no bar. This assumes the harness signs in with that subscription: the model id can't
  show whether it uses an API key instead.
- Click the bar for **details**: usage vs. pace, how much of the 5-hour limit is left, a daily budget that lands at
  100% on reset, projections from the week-to-date and last-24h rates, when
  you would run out, a week-so-far chart and model-scoped weekly limits. Switch between providers (Claude Code, Codex, Muse Code, Grok, …).
- **Choose which providers to show** with the settings button in the details
  popup (or `bb weekly-usage hide-provider <id>`). A hidden provider's bar
  never appears, even on its own threads.
- A `bb weekly-usage show` command for agents and terminals.

## How it works

Usage comes from bb's own provider usage reports, so any provider bb reports
usage for (Claude Code, Codex, Muse Code, …) appears automatically. bb doesn't report Grok, so
the plugin asks Grok Build itself: it briefly starts Grok's agent and reads the
plan's weekly credit usage with Grok's own sign-in. The plugin samples the
weekly number every few minutes and keeps 8 days of samples in its local
storage to compute the recent burn rate. Provider queries use your existing sign-ins. Provider subscriptions may be required.

## Antigravity

When Antigravity reports separate weekly limits, the bar and Duo Rail Plus use
the most-used model family with an upcoming reset. If no family reports
an upcoming reset, they show the most-used weekly limit. An account-wide
weekly limit takes priority when available. Open details for the other
families and five-hour limits.

Weekly Usage tracks each family separately. For an active Antigravity week,
a dotted line estimates usage from zero at the weekly reset to the first
reading. Recorded history uses a solid line. The estimate never affects
budgets, projections or the last 24 hours of usage.
