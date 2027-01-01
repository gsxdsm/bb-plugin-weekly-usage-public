---
name: weekly-usage
description: Check the user's weekly subscription usage and pacing (Claude Code, Codex, Muse Code, Grok and other providers) with `bb weekly-usage show`. Use when asked how much weekly limit is left, whether usage is on pace, or before starting a large, expensive task.
---

# Weekly usage

The Weekly Usage plugin shows a slim bar with each chat composer (below it on phones, in the
bottom safe area; above it on desktop) with the
current provider's weekly limit and a pace marker. Clicking it opens details.
Agents read the same data from the CLI.

## Commands

| Command | Effect |
| --- | --- |
| `bb weekly-usage show` | Per visible provider: % of weekly limit used, pace status, reset countdown, projections and daily budget. |
| `bb weekly-usage show --thread <id>` | Only the provider that thread runs on (use `$BB_THREAD_ID` for your own thread). |
| `bb weekly-usage show --all` | Include providers the user hid. |
| `bb weekly-usage show --refresh` | Ask providers for fresh numbers first. |
| `bb weekly-usage show --json` | The same, as JSON with a `pacing` object per provider. |
| `bb weekly-usage providers` | List providers and whether the bar shows them. |
| `bb weekly-usage show-provider <id>` / `hide-provider <id>` | Change which providers the bar and details show. Only do this when the user asks. |

**Pi, OpenCode and the bb harness** run other vendors' models, so they show the
subscription the model draws from: `anthropic/…` is Claude Code,
`openai-codex/…` (or `openai/…` in OpenCode) is Codex, `google-ai-ultra/…` is
Antigravity and `opencode-go/…` is OpenCode. Other routes, such as API keys,
gateways and local models, show no bar. This assumes the harness signs in with that subscription: the model id can't
show whether it uses an API key instead.

## Reading pacing

- **Pace** is linear: with 3.5 of 7 days elapsed, pace is 50%. "Ahead of pace"
  means usage is above that line and the limit may run out before reset.
- **Projected at reset (week average)** extends the week-to-date average rate.
- **Projected at reset (last 24h)** extends the trailing-24h rate. It needs a
  few hours of samples that the plugin collects while bb runs.
- **Daily budget** is the % per remaining day that lands exactly at 100%.

## Grok

bb doesn't report Grok Build usage, so the plugin asks Grok itself and files
the result under `acp-grok`. It starts `grok agent stdio` (the process bb runs
for Grok threads), calls Grok's `_x.ai/billing` method, and stops it. Grok uses
its own sign-in; the plugin never reads Grok credentials. The method is
undocumented, so if it fails the plugin falls back to `grok usage --json`, and
the popup shows Grok's reason when neither works.

## Settings

`barPosition` (`below`, the default, or `above`): where the bar sits. Below uses
the strip by the home indicator and falls back to above where there is none.
`showProviderIcon` (default true): show the provider's icon before "Week" in the bar.
`pollMinutes` (default 10, minimum 2): how often the plugin refreshes usage.
`grokEnabled` (default true): include Grok. `grokPath`: the `grok` binary, when
it isn't in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin or PATH.
Change with `bb plugin config weekly-usage`, then `bb plugin reload weekly-usage`.

`showRemaining` (default false): switch the bar and allowance details from used to remaining.
The Used/Remaining button in the details saves the same preference. Pacing, projections,
and the history chart continue to describe consumption. Set it from the CLI with
`bb plugin config weekly-usage set showRemaining true` (or `false` for used).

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
