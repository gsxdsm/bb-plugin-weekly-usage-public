// bb-plugin-weekly-usage — frontend.
//
// A slim weekly-usage bar for every chat composer. On a phone it sits below the
// composer, in the bottom safe area (fixed there, so the composer keeps its
// height and nothing moves up); it hides while the keyboard takes that strip.
// Without a safe area (desktop, browsers) it sits above the composer as a bare
// composer banner. In a thread it shows only that thread's provider (live, so a
// provider switch updates it); in a new-thread composer, the provider picked
// there. A tick marks where linear pace says usage should be. Clicking it
// opens the plugin's own details panel (portaled above the bar) with pacing,
// projections, daily budget, history,
// model-scoped and session windows, and the other providers. The user picks
// which providers appear (the settings button in the popup, or the CLI).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  useComposer,
  useRpc,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { rpcContract, type ProviderUsage, type UsageWindow } from "./lib/contract";
import { barProvider } from "./lib/bar-provider";
import { accountProviderId, isHarness } from "./lib/account";
import { fiveHourReading, isFiveHour, mainFiveHour } from "./lib/five-hour";
import {
  chartHistory,
  computePacing,
  formatDuration,
  PACE_LABEL,
  WEEK_MS,
  type Pacing,
  toneFor,
  type PaceStatus,
} from "./lib/pacing";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { usePortalScopeProps } from "@/lib/portal-scope";


/** Re-render every minute so countdowns and pace stay current between fetches. */
function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function useUsage() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "usage_snapshot", input: {} });
}

/**
 * The composer's thread and the provider it runs on; in a new-thread composer,
 * the provider picked there. For a harness (Pi, OpenCode, bb harness) it is the
 * provider whose subscription the model draws from.
 * Reads bb's live thread list first, so a provider switch mid-thread updates
 * the bar at once; falls back to `threads.get` for threads outside that list
 * (for example archived ones). `providerId` is null while unresolved.
 */
function useComposerThreadProvider(): { threadId: string | null; providerId: string | null } {
  const { scope, selection } = useComposer();
  const sdk = useSdk();
  const threadId = scope.kind === "new-thread" ? null : scope.threadId;
  const { threads } = experimental_useSidebarThreads();
  const live = threadId === null ? undefined : threads.find((t) => t.id === threadId)?.providerId;
  const [fetched, setFetched] = useState<{ threadId: string; providerId: string } | null>(null);
  useEffect(() => {
    if (threadId === null || live !== undefined) return;
    const controller = new AbortController();
    sdk.threads
      .get({ threadId, signal: controller.signal })
      .then((thread) => setFetched({ threadId, providerId: thread.providerId }))
      .catch(() => {});
    return () => controller.abort();
  }, [sdk, threadId, live]);
  const runsOn =
    threadId === null
      ? (selection?.providerId ?? null)
      : (live ?? (fetched !== null && fetched.threadId === threadId ? fetched.providerId : null));
  // The picker's model; a composer without pickers asks for the thread's last one.
  const picked = selection !== null && selection.providerId === runsOn ? (selection.model ?? null) : null;
  const needsModel = threadId !== null && picked === null && runsOn !== null && isHarness(runsOn);
  const [last, setLast] = useState<{ threadId: string; model: string } | null>(null);
  useEffect(() => {
    if (!needsModel || threadId === null) return;
    let stale = false;
    sdk.threads
      .defaultExecutionOptions({ threadId })
      .then((options) => {
        if (!stale && options) setLast({ threadId, model: options.model });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [sdk, threadId, needsModel]);
  const model = picked ?? (last !== null && last.threadId === threadId ? last.model : null);
  const providerId = runsOn === null ? null : accountProviderId(runsOn, model);
  return { threadId, providerId };
}

/** Provider display names from bb's provider registry, falling back to the id. */
function useProviderName(): (id: string) => string {
  const { providers } = experimental_useProviders();
  return useMemo(() => {
    const names = new Map(providers.map((p) => [p.id, p.displayName]));
    return (id: string) => names.get(id) ?? id;
  }, [providers]);
}

/** bb's record for an agent provider (id, logo, icon, tint), for its icon. */
function useProviderRecord(id: string | null) {
  const { providers } = experimental_useProviders();
  return useMemo(() => (id === null ? null : providers.find((p) => p.id === id) ?? { id }), [providers, id]);
}

const TONE: Record<PaceStatus, { bar: string; text: string }> = {
  under: { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" },
  "on-pace": { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" },
  ahead: { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" },
  "way-ahead": { bar: "bg-destructive", text: "text-destructive" },
  unknown: { bar: "bg-muted-foreground", text: "text-muted-foreground" },
};

const pct = (value: number | null, digits = 0) =>
  value === null ? "—" : `${value.toFixed(digits)}%`;

function formatClock(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}

const displayedPercent = (used: number, remaining: boolean) => remaining ? Math.max(0, 100 - used) : used;

function UsageTrack({
  usedPercent,
  expectedPercent,
  tone,
  className,
  alwaysRemaining = false,
}: {
  usedPercent: number;
  expectedPercent: number | null;
  tone: PaceStatus;
  className?: string;
  /** Fill by the amount left whatever the used/remaining setting says. */
  alwaysRemaining?: boolean;
}) {
  const { values } = useSettings();
  const remaining = alwaysRemaining || values?.showRemaining === true;
  return (
    <div className={cn("relative h-1.5 w-full overflow-visible rounded-full bg-muted", className)}>
      <div
        className={cn("h-full rounded-full transition-[width] duration-500", TONE[tone].bar)}
        style={{ width: `${Math.min(100, Math.max(0, displayedPercent(usedPercent, remaining)))}%` }}
      />
      {expectedPercent === null ? null : (
        <div
          aria-hidden
          title={`Pace: ${pct(displayedPercent(expectedPercent, remaining))} ${remaining ? "remaining" : "used"}`}
          className="absolute -top-0.5 h-2.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground/60"
          style={{ left: `${Math.min(100, Math.max(0, displayedPercent(expectedPercent, remaining)))}%` }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the bar

/**
 * The bottom strip bb leaves under its content, in px.
 * `space` is what bb pads by (`--bb-safe-area-bottom`, else the env inset);
 * the iOS app can shrink it, for example to 0 while the keyboard is up.
 * `device` is the raw `env(safe-area-inset-bottom)`: 0 on desktop and in
 * browsers, which tells "no strip at all" apart from "strip hidden for now".
 */
function useSafeAreaBottom(): { space: number; device: number } {
  const [inset, setInset] = useState({ space: 0, device: 0 });
  // Layout effect: read before the first paint, so a newly opened chat doesn't
  // flash the in-flow bar for a frame before moving it into the strip.
  useLayoutEffect(() => {
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:fixed;left:0;bottom:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
      "padding-bottom:var(--bb-safe-area-bottom,env(safe-area-inset-bottom));padding-top:env(safe-area-inset-bottom)";
    document.body.appendChild(probe);
    const read = () => {
      const style = getComputedStyle(probe);
      const space = parseFloat(style.paddingBottom) || 0;
      const device = parseFloat(style.paddingTop) || 0;
      setInset((prev) => (prev.space === space && prev.device === device ? prev : { space, device }));
    };
    read();
    // bb updates the variable without a resize (keyboard show/hide), so also
    // re-read on viewport changes and on a slow tick.
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", read);
    window.visualViewport?.addEventListener("resize", read);
    const timer = setInterval(read, 1_000);
    return () => {
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", read);
      window.visualViewport?.removeEventListener("resize", read);
      clearInterval(timer);
      probe.remove();
    };
  }, []);
  return inset;
}

/** Below this the strip can't hold the bar clear of the home indicator. */
const MIN_SAFE_AREA_PX = 16;
/** bb's left padding on the row under the composer (`pl-[15px]`): the inset used until one is measured. */
const FOOTER_INSET_LEFT_PX = 15;
/** Bottom of the strip left to the home indicator. */
const HOME_INDICATOR_CLEARANCE_PX = 9;

/**
 * Left/right edges of the visible content inside `root`: the leftmost and
 * rightmost leaf elements (icons, chips, text runs, buttons) that have a box.
 * Padding and invisible spacing don't count, so a bar aligned to these edges
 * lines up with what the eye sees.
 */
function contentEdges(root: HTMLElement, skip: HTMLElement | null): { left: number; right: number } | null {
  let left = Infinity;
  let right = -Infinity;
  const bounds = root.getBoundingClientRect();
  const nodes = root.querySelectorAll<HTMLElement | SVGElement>("*");
  const limit = Math.min(nodes.length, 600);
  for (let i = 0; i < limit; i++) {
    const node = nodes[i]!;
    if (skip !== null && skip.contains(node)) continue;
    // Leaves only (an <svg> counts as one leaf), so containers' padding is ignored.
    const isLeaf = node instanceof SVGSVGElement || (node.childElementCount === 0 && !(node.parentElement instanceof SVGElement));
    if (!isLeaf) continue;
    const rect = node.getBoundingClientRect();
    // Skip 1px screen-reader text and anything spilling outside the area.
    if (rect.width <= 1 || rect.height <= 1) continue;
    if (rect.right <= bounds.left || rect.left >= bounds.right) continue;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || style.opacity === "0") continue;
    left = Math.min(left, rect.left);
    right = Math.max(right, rect.right);
  }
  return Number.isFinite(left) && Number.isFinite(right) && right > left ? { left, right } : null;
}

/**
 * Folded Duo (bb hides the row under the composer): line the bar up with the
 * input's text, evenly on both sides. Left is where the text starts (the
 * editor's content edge, so the placeholder too); the right edge mirrors that
 * same inset from the rounded border.
 * User preference (2026-11-14): the text, not the border or the send button;
 * "even both sides". Measured then: border 16–441, text start 33, so 33–424.
 */
function textInsetEdges(box: HTMLElement, boxRect: DOMRect): { left: number; right: number } | null {
  if (boxRect.width <= 1) return null;
  const editor = box.querySelector<HTMLElement>('[contenteditable="true"], textarea');
  const editorRect = editor?.getBoundingClientRect();
  if (!editor || !editorRect || editorRect.width <= 1) return null;
  const textLeft = editorRect.left + (parseFloat(getComputedStyle(editor).paddingLeft) || 0);
  const inset = Math.max(0, textLeft - boxRect.left);
  return { left: boxRect.left + inset, right: boxRect.right - inset };
}

interface ShellBox {
  left: number;
  width: number;
  /** The composer shell's bottom edge sits within reach of the screen bottom. */
  atBottom: boolean;
}

/**
 * Track where the bar goes for the composer shell that contains `marker`.
 *
 * Two parts, at two speeds:
 * - The inset (how far in from the shell's edges the bar's text sits) needs a
 *   DOM scan, so it is measured when the shell changes, on resizes and on a 2s
 *   tick. The left inset is where the content directly above starts: the first
 *   icon/text of bb's row under the composer when shown, otherwise the input's
 *   text start (folded Duo). The right inset mirrors it, so both sides match
 *   (user request).
 * - Which shell, and where it is, is read every animation frame. Switching
 *   chats can move the marker into another composer or slide the pane without
 *   resizing anything; holding on to the shell found at mount left the bar at
 *   the old composer's spot, off screen, until something re-ran the effect
 *   (user report 2026-11-14: "renders off screen for a few seconds then snaps
 *   in place"). While no shell is found or it is not fully on screen, there is
 *   no bar.
 */
function useComposerShellBox(markerRef: RefObject<HTMLElement | null>, enabled: boolean): ShellBox | null {
  const [box, setBox] = useState<ShellBox | null>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    let shell: HTMLElement | null = null;
    let inset = FOOTER_INSET_LEFT_PX;
    const measureInset = () => {
      if (shell === null) return;
      const rect = shell.getBoundingClientRect();
      if (rect.width <= 1) return;
      const footer = shell.querySelector<HTMLElement>("[data-follow-up-composer-footer]");
      const footerShown = footer !== null && footer.getBoundingClientRect().height > 0;
      const composerBox = shell.querySelector<HTMLElement>("[data-follow-up-composer-anchor]") ?? shell;
      const edges = footerShown ? contentEdges(footer, null) : textInsetEdges(composerBox, composerBox.getBoundingClientRect());
      if (edges !== null) inset = Math.max(0, Math.min(rect.width / 3, edges.left - rect.left));
    };
    const observer = new ResizeObserver(measureInset);
    const attach = (next: HTMLElement | null) => {
      observer.disconnect();
      shell = next;
      inset = FOOTER_INSET_LEFT_PX;
      if (next === null) return;
      observer.observe(next);
      next.querySelectorAll("[data-follow-up-composer-footer], [data-follow-up-composer-anchor]").forEach((el) => observer.observe(el));
      measureInset();
    };
    const place = () => {
      const marker = markerRef.current;
      const current = marker?.isConnected ? marker.closest<HTMLElement>("[data-app-composer]") : null;
      if (current !== shell) attach(current ?? null);
      const rect = shell?.getBoundingClientRect();
      const onScreen = rect !== undefined && rect.width > 1 && rect.left >= -4 && rect.right <= window.innerWidth + 4;
      setBox((prev) => {
        if (!onScreen || rect === undefined) return null;
        const next = {
          left: rect.left + inset,
          width: Math.max(0, rect.width - inset * 2),
          // A composer far from the screen bottom (a split pane, an embedded
          // composer) doesn't get the bar at the bottom of the screen.
          atBottom: window.innerHeight - rect.bottom < 160,
        };
        return prev && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.width - next.width) < 0.5 && prev.atBottom === next.atBottom ? prev : next;
      });
    };
    const update = () => {
      measureInset();
      place();
    };
    place();
    let frame = requestAnimationFrame(function loop() {
      place();
      frame = requestAnimationFrame(loop);
    });
    // Footer chips change width without resizing the shell (branch, mode).
    const timer = setInterval(update, 2_000);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [markerRef, enabled]);
  return enabled ? box : null;
}

function UsageBanner() {
  const { data } = useUsage();
  const thread = useComposerThreadProvider();
  const providerName = useProviderName();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const markerRef = useRef<HTMLSpanElement>(null);
  const { values: settings } = useSettings();
  // "below" (default): in the bottom safe area; "above": the in-flow banner.
  const wantsBelow = settings?.barPosition !== "above";
  const showIcon = settings?.showProviderIcon !== false;
  const safeArea = useSafeAreaBottom();
  const safeBottom = safeArea.space;
  // The device has a bottom strip (a phone), even if bb has it at 0 right now.
  const deviceHasStrip = wantsBelow && safeArea.device >= MIN_SAFE_AREA_PX;
  const useSafeArea = deviceHasStrip && safeBottom >= MIN_SAFE_AREA_PX;
  const shell = useComposerShellBox(markerRef, useSafeArea);
  const provider = data ? barProvider(data.providers, new Set(data.hiddenProviders), thread) : null;
  const providerRecord = useProviderRecord(provider?.providerId ?? null);
  if (provider === null || provider.weekly === null) {
    // Keep the marker while usage loads, so the shell is found before the bar shows.
    return <span ref={markerRef} aria-hidden className="pointer-events-none absolute size-0" />;
  }
  const pacing = computePacing({ ...provider.weekly, nowMs: now, history: provider.history });
  const tone = toneFor(pacing);
  const fiveHourWindow = mainFiveHour(provider);
  const { left: fiveHourLeft = null, tone: fiveHourTone = "unknown" } = fiveHourWindow ? fiveHourReading(fiveHourWindow, now) : {};
  const fiveHour = fiveHourLeft === null ? null : { left: fiveHourLeft, tone: fiveHourTone };
  const providerLabel = providerName(provider.providerId);
  const name = provider.weekly.model ? `${providerLabel} · ${provider.weekly.model}` : providerLabel;
  const panel = open ? (
    <UsagePanel anchorRef={buttonRef} markerRef={markerRef} onClose={() => setOpen(false)} />
  ) : null;
  const flush = useSafeArea && shell !== null && shell.atBottom;
  const icon =
    showIcon && providerRecord !== null ? (
      <ProviderIcon providerKind="agent" provider={providerRecord} aria-hidden className={fiveHour ? "size-[11px] shrink-0" : "size-3.5 shrink-0"} />
    ) : null;
  const button = renderBarButton({ ref: buttonRef, name, pacing, tone, open, flush, icon, fiveHour, remaining: settings?.showRemaining === true, onToggle: () => setOpen((value) => !value) });

  // On a phone, never fall back above the composer (nothing may push it up):
  // hide the bar while the strip is gone (keyboard up) or when this composer
  // isn't at the bottom of the screen (a split pane).
  if (deviceHasStrip && (!useSafeArea || (shell !== null && !shell.atBottom))) {
    return <span ref={markerRef} aria-hidden className="pointer-events-none absolute size-0" />;
  }

  if (!useSafeArea || (shell !== null && !shell.atBottom)) {
    return (
      <div className="px-1">
        {/* Keeps the shell measurable if a safe area appears later. */}
        <span ref={markerRef} aria-hidden className="absolute size-0" />
        {button}
        {panel}
      </div>
    );
  }

  /*
   * Below the composer, inside the bottom safe area. The in-flow marker is
   * absolutely positioned (zero size, out of the composer grid), so the
   * composer keeps its height and nothing above it moves. The bar is fixed in
   * the strip under the composer, at the composer's width, clear of the home
   * indicator.
   */
  return (
    <>
      <span ref={markerRef} aria-hidden className="pointer-events-none absolute size-0" />
      {shell === null
        ? null
        : createPortal(
            <SafeAreaBarFrame left={shell.left} width={shell.width} height={safeBottom - HOME_INDICATOR_CLEARANCE_PX}>
              {button}
            </SafeAreaBarFrame>,
            document.body,
          )}
      {panel}
    </>
  );
}

/** Fixed strip in the bottom safe area that holds the bar. */
function SafeAreaBarFrame({ left, width, height, children }: { left: number; width: number; height: number; children: ReactNode }) {
  const scopeProps = usePortalScopeProps();
  return (
    <div
      {...scopeProps}
      className="fixed z-40 flex items-center"
      style={{ left, width, bottom: HOME_INDICATOR_CLEARANCE_PX, height }}
    >
      {children}
    </div>
  );
}

/**
 * The start of the bar when a 5-hour limit is reported: a ring of what is left
 * around the provider's logo (an empty, smaller ring without one), "5h NN%" and
 * a divider. Negative margins keep it from making the bar taller.
 */
function FiveHourMark({ left, tone, logo }: { left: number; tone: PaceStatus; logo: ReactNode }) {
  const color = tone === "on-pace" ? "text-foreground/80" : TONE[tone].text;
  const radius = logo ? 22 : 20;
  return (
    <>
      <span className="flex shrink-0 items-center gap-1">
        {/* The logo stays outside the ring's colour: it is drawn in the text colour. */}
        <span className={cn("relative flex shrink-0 items-center justify-center", logo ? "-my-[3px] size-5" : "-my-px size-[13px]")}>
          <svg viewBox="0 0 50 50" aria-hidden className={cn("absolute inset-0 size-full", color)} fill="none" strokeWidth={logo ? 4 : 8}>
            <circle cx={25} cy={25} r={radius} className="stroke-foreground/20" />
            {/* No arc at 0: its round cap would still draw a dot. */}
            {left === 0 ? null : (
              <circle cx={25} cy={25} r={radius} stroke="currentColor" strokeLinecap="round" pathLength={100} strokeDasharray={`${left} 100`} transform="rotate(-90 25 25)" />
            )}
          </svg>
          {logo}
        </span>
        <span className={cn("whitespace-nowrap tabular-nums", color)}>5h {left}%</span>
      </span>
      <span aria-hidden className="-my-px h-3 w-px shrink-0 bg-border" />
    </>
  );
}

function renderBarButton({
  ref,
  name,
  pacing,
  tone,
  open,
  onToggle,
  remaining = false,
  flush = false,
  icon = null,
  fiveHour = null,
}: {
  /** The 5-hour limit, or null when none is reported or its reading is out of date. */
  fiveHour?: { left: number; tone: PaceStatus } | null;
  remaining?: boolean;
  flush?: boolean;
  /** Provider icon shown before "Week" (the showProviderIcon setting). */
  icon?: ReactNode;
  ref: RefObject<HTMLButtonElement | null>;
  name: string;
  pacing: Pacing;
  tone: PaceStatus;
  open: boolean;
  onToggle: () => void;
}) {
  const label = `${name} weekly usage ${pct(displayedPercent(pacing.usedPercent, remaining))} ${remaining ? "remaining" : "used"}, ${PACE_LABEL[pacing.status]}${fiveHour ? `, 5-hour limit ${fiveHour.left}% left` : ""}`;
  return (
    <button
      ref={ref}
      type="button"
      aria-label={`${label}. ${open ? "Hide" : "Show"} usage details`}
      aria-expanded={open}
      aria-haspopup="dialog"
      title={`${name} weekly usage — click for details and pacing`}
      onClick={onToggle}
      className={cn(
        "group flex h-full max-h-6 items-center gap-2 rounded-md px-1.5 py-1 text-left text-[11px] leading-none text-muted-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        // Flush: the text sits exactly on the frame's edges (the row above's
        // text edges); the hover highlight bleeds 6px past them.
        flush ? "-mx-1.5 w-[calc(100%+0.75rem)]" : "w-full",
        // With the 5-hour mark, a narrow bar on a wide screen (a split pane)
        // drops the reset time first, then the pace word.
        fiveHour && "@container",
      )}
    >
      {fiveHour ? <FiveHourMark left={fiveHour.left} tone={fiveHour.tone} logo={icon} /> : icon}
      <span className="shrink-0 font-medium text-foreground/80">Week</span>
      <UsageTrack usedPercent={pacing.usedPercent} expectedPercent={pacing.expectedPercent} tone={tone} className="min-w-12 flex-1" />
      <span className="shrink-0 tabular-nums text-foreground/80">{pct(displayedPercent(pacing.usedPercent, remaining))} {remaining ? "left" : "used"}</span>
      <span className={cn("hidden shrink-0", fiveHour ? "sm:@min-[370px]:inline" : "sm:inline", TONE[tone].text)}>{PACE_LABEL[pacing.status]}</span>
      {pacing.msUntilReset === null ? null : (
        <span className={cn("hidden shrink-0 tabular-nums", fiveHour ? "md:@min-[480px]:inline" : "md:inline")}>· resets {formatDuration(pacing.msUntilReset)}</span>
      )}
      {/* In the strip the bar must end on the content edge above, so the
          hover-only arrow (which still takes room) is left out there. */}
      {flush ? null : (
        <Icon name="ChevronUp" className={cn("size-3 shrink-0 transition-[opacity,transform]", open ? "rotate-180 opacity-100" : "opacity-0 group-hover:opacity-100")} />
      )}
    </button>
  );
}

interface PanelBox {
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
}

/**
 * Where the panel goes: just above the bar's composer shell, at the shell's
 * width, within the visible viewport. The bar sits either at the top of that
 * shell (in-flow) or under it in the safe area; either way the panel opens
 * above the composer rather than over it.
 */
function measurePanel(anchor: HTMLElement, inComposer: HTMLElement | null): PanelBox {
  // The bar may be portaled out of the composer (safe-area mode), so find the
  // shell from the in-composer marker when there is one.
  const target = (inComposer ?? anchor).closest<HTMLElement>("[data-app-composer]") ?? anchor;
  const rect = target.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewTop = viewport?.offsetTop ?? 0;
  const viewWidth = viewport?.width ?? window.innerWidth;
  const gap = 6;
  const margin = 8;
  const width = Math.min(Math.max(rect.width, 288), viewWidth - margin * 2);
  const left = Math.min(Math.max(rect.left, margin), viewWidth - width - margin);
  return {
    left,
    width,
    bottom: window.innerHeight - rect.top + gap,
    // Never taller than the space between the top of the visible area and the composer.
    maxHeight: Math.max(120, Math.min(352, rect.top - viewTop - gap - margin)),
  };
}

/**
 * The details panel, portaled to <body> and fixed just above the composer.
 *
 * It replaces bb's composer popup, which opened invisibly on the unfolded Duo
 * (Duo Rail saw a dialog open, but nothing showed). Rendering outside the
 * composer means no composer ancestor can clip, cover or misplace it, and the
 * same panel serves narrow and wide screens. Closes on a tap outside it or the
 * bar, on Escape, and when the bar unmounts.
 */
function UsagePanel({
  anchorRef,
  markerRef,
  onClose,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  markerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const scopeProps = usePortalScopeProps();
  const [box, setBox] = useState<PanelBox | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current;
      if (anchor !== null) setBox(measurePanel(anchor, markerRef.current));
    };
    update();
    const observer = new ResizeObserver(update);
    if (anchorRef.current !== null) {
      observer.observe(anchorRef.current);
      const shell = (markerRef.current ?? anchorRef.current).closest("[data-app-composer]");
      if (shell !== null) observer.observe(shell);
    }
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [anchorRef, markerRef]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      closeRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anchorRef]);

  if (box === null) return null;
  return createPortal(
    <div
      {...scopeProps}
      ref={panelRef}
      role="dialog"
      aria-label="Weekly usage details"
      className="fixed z-50 overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
      style={{ left: box.left, width: box.width, bottom: box.bottom }}
    >
      <UsageDetails maxHeight={box.maxHeight} />
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- details

function Stat({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: PaceStatus }) {
  return (
    <div className="min-w-0 rounded bg-muted/50 px-2 py-1" title={note}>
      <div className="truncate text-[10px] leading-tight text-muted-foreground">{label}</div>
      <div className={cn("truncate text-xs font-semibold leading-tight tabular-nums", tone ? TONE[tone].text : "text-foreground")}>{value}</div>
    </div>
  );
}

/** Week-to-date usage line against the linear pace diagonal. */
function HistoryChart({ provider, pacing, now }: { provider: ProviderUsage; pacing: Pacing; now: number }) {
  if (pacing.resetsAtMs === null) return null;
  const chart = chartHistory(provider.providerId, provider.history, pacing.resetsAtMs, now, pacing.usedPercent);
  if (!chart) {
    return <p className="text-xs text-muted-foreground">Waiting for an active week and enough readings to draw the chart.</p>;
  }
  const { start, points, estimated } = chart;
  const first = points[0];
  const W = 280;
  const H = 32;
  const x = (at: number) => ((at - start) / WEEK_MS) * W;
  const y = (v: number) => H - (Math.min(100, v) / 100) * H;
  const path = points.map((s, i) => `${i === 0 ? "M" : "L"}${x(s.at).toFixed(1)},${y(s.usedPercent).toFixed(1)}`).join(" ");
  const nowX = x(now);
  return (
    <figure className="space-y-1">
      <svg viewBox={`-2 -2 ${W + 4} ${H + 4}`} className="h-12 w-full" preserveAspectRatio="none" role="img" aria-label="Weekly usage so far against pace">
        <line x1={0} y1={H} x2={W} y2={0} className="stroke-muted-foreground/40" strokeDasharray="3 3" strokeWidth={1} />
        <line x1={nowX} y1={0} x2={nowX} y2={H} className="stroke-border" strokeWidth={1} />
        {estimated && <line x1={0} y1={H} x2={x(first.at)} y2={y(first.usedPercent)}
          className="stroke-primary" strokeDasharray="0.1 3" strokeLinecap="round" strokeWidth={1.75} />}
        <path d={path} fill="none" className="stroke-primary" strokeWidth={1.75} strokeLinejoin="round" />
        <circle cx={x(first.at)} cy={y(first.usedPercent)} r={1.8} className="fill-primary" />
      </svg>
      {estimated && <figcaption className="text-[11px] text-muted-foreground">Dotted line estimates usage from the weekly reset to the first reading.</figcaption>}
    </figure>
  );
}

/** The featured 5-hour limit, always as the amount left. */
function FiveHourLimit({ window, now }: { window: UsageWindow; now: number }) {
  const { left, tone, resetsAtMs } = fiveHourReading(window, now);
  return (
    <div role="group" aria-label="5-hour limit" className="space-y-1">
      <div className="flex items-baseline gap-1.5 whitespace-nowrap">
        <span className="shrink-0 font-medium text-foreground">5-hour limit</span>
        {window.model ? <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={window.label}>{window.model}</span> : null}
        {left === null ? null : (
          <span className={cn("ml-auto shrink-0 text-sm font-semibold leading-tight tabular-nums", tone === "on-pace" ? "text-foreground" : TONE[tone].text)}>{left}% left</span>
        )}
      </div>
      {left === null ? (
        <p className="text-[11px] text-muted-foreground">Reset passed, waiting for a new reading</p>
      ) : (
        <>
          <div role="meter" aria-label="5-hour limit left" aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={`${left}% left`}>
            <UsageTrack usedPercent={100 - left} expectedPercent={null} tone={tone} alwaysRemaining />
          </div>
          {resetsAtMs === null ? null : (
            <p className="text-[11px] tabular-nums text-muted-foreground">
              Resets {new Date(resetsAtMs).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} · in {formatDuration(Math.max(60_000, resetsAtMs - now))}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** A further 5-hour window (another model family) in the small list: also the amount left. */
function FiveHourRow({ window, now }: { window: UsageWindow; now: number }) {
  const { left, tone, resetsAtMs } = fiveHourReading(window, now);
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="w-24 shrink-0 truncate text-foreground" title={window.label}>{window.label}</span>
      {left === null ? <span className="flex-1" /> : (
        <UsageTrack usedPercent={100 - left} expectedPercent={null} tone={tone} className="h-1 flex-1" alwaysRemaining />
      )}
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {left === null ? "Reset passed" : `${left}% left${resetsAtMs === null ? "" : ` · ${formatDuration(resetsAtMs - now)}`}`}
      </span>
    </div>
  );
}

function WindowRow({ window, now }: { window: UsageWindow; now: number }) {
  const { values } = useSettings();
  const remaining = values?.showRemaining === true;
  const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const tone = toneFor({ usedPercent: window.usedPercent, status: "on-pace" });
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="w-24 shrink-0 truncate text-foreground" title={window.label}>{window.label}</span>
      <UsageTrack usedPercent={window.usedPercent} expectedPercent={null} tone={tone} className="h-1 flex-1" />
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {pct(displayedPercent(window.usedPercent, remaining))} {remaining ? "left" : "used"}
        {Number.isFinite(resetMs) ? ` · ${formatDuration(Math.max(0, resetMs - now))}` : ""}
      </span>
    </div>
  );
}

/** Show/hide toggles for every provider bb reports usage for. Saved by the plugin server. */
function ProviderVisibilityList({
  providers,
  hidden,
  threadProviderId,
}: {
  providers: readonly ProviderUsage[];
  hidden: ReadonlySet<string>;
  threadProviderId: string | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const providerName = useProviderName();
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (providers.length === 0) return <p className="text-xs text-muted-foreground">No providers report usage yet.</p>;
  return (
    <div className="space-y-1">
      <ul className="divide-y divide-border rounded-md border border-border">
        {providers.map((p) => {
          const visible = !hidden.has(p.providerId);
          const detail =
            p.status === "ok"
              ? p.weekly
                ? `${Math.round(p.weekly.usedPercent)}% of weekly limit used`
                : "no weekly limit"
              : p.status.replace("_", " ");
          return (
            <li key={p.providerId} className="flex items-center gap-2 px-2 py-1">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs text-foreground">
                  {providerName(p.providerId)}
                  {p.providerId === threadProviderId ? <span className="text-muted-foreground"> · this thread</span> : null}
                </div>
                <div className="truncate text-[11px] text-muted-foreground">{detail}</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={visible}
                aria-label={`Show ${providerName(p.providerId)}`}
                aria-busy={pending === p.providerId}
                onClick={() => {
                  // Ignore repeat taps while saving instead of disabling: a focused
                  // button that becomes disabled drops focus out of the panel.
                  if (pending === p.providerId) return;
                  setPending(p.providerId);
                  setFailed(null);
                  rpc
                    .call("providers_set_visible", { providerId: p.providerId, visible: !visible })
                    .catch(() => setFailed(p.providerId))
                    .finally(() => setPending(null));
                }}
                className={cn(
                  "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors aria-busy:opacity-50",
                  visible ? "bg-primary" : "bg-muted-foreground/30",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-3 rounded-full bg-background shadow transition-transform",
                    visible ? "translate-x-3.5" : "translate-x-0.5",
                  )}
                />
              </button>
            </li>
          );
        })}
      </ul>
      {failed ? <p role="alert" className="text-[11px] text-destructive">Could not save {providerName(failed)}. Try again.</p> : null}
    </div>
  );
}

/** Cancel the default press action so focus stays put (see the popup shell). */
function keepFocus(event: { preventDefault(): void }) {
  event.preventDefault();
}

function UsageDetails({ maxHeight }: { maxHeight?: number } = {}) {
  const { data, error, isFetching } = useUsage();
  const rpc = useRpc<typeof rpcContract>();
  const thread = useComposerThreadProvider();
  const providerName = useProviderName();
  const now = useNow(30_000);
  const { values } = useSettings();
  const remaining = values?.showRemaining === true;
  const [savingDisplay, setSavingDisplay] = useState(false);
  const [displayError, setDisplayError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [configuring, setConfiguring] = useState(false);

  const hidden = useMemo(() => new Set(data?.hiddenProviders ?? []), [data]);
  // Installed providers the user has not hidden; the thread's provider first.
  const providers = useMemo(
    () =>
      (data?.providers ?? [])
        .filter((p) => p.status !== "not_installed" && !hidden.has(p.providerId))
        .sort((a, b) => Number(b.providerId === thread.providerId) - Number(a.providerId === thread.providerId)),
    [data, hidden, thread.providerId],
  );
  const provider =
    providers.find((p) => p.providerId === selected) ??
    providers.find((p) => p.providerId === thread.providerId) ??
    barProvider(providers, hidden, { threadId: null, providerId: null }) ??
    providers[0] ??
    null;

  if (data === undefined) {
    return <div className="p-4 text-sm text-muted-foreground">{error ? `Could not load usage: ${error.message}` : "Loading usage…"}</div>;
  }

  const iconButton = "shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50";
  const updated = data.fetchedAt ? `Updated ${formatDuration(Math.max(0, now - data.fetchedAt))} ago` : "Not fetched yet";
  const header = (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-xs font-semibold text-foreground">{configuring ? "Providers to show" : "Weekly usage"}</span>
      <button
        type="button"
        className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
        aria-label="Show remaining usage"
        aria-pressed={remaining}
        aria-busy={savingDisplay}
        onClick={async () => {
          if (savingDisplay || values === undefined) return;
          setSavingDisplay(true);
          setDisplayError(null);
          try {
            await rpc.call("display_set", { showRemaining: !remaining });
          } catch {
            setDisplayError("Could not save display preference. Try again.");
          } finally {
            setSavingDisplay(false);
          }
        }}
      >
        {remaining ? "Remaining" : "Used"}
      </button>
      {/* Provider chips sit in the header row and scroll sideways, so they never add height. */}
      <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]" role="tablist" aria-label="Provider">
        {configuring || providers.length < 2
          ? null
          : providers.map((p) => (
              <button
                key={p.providerId}
                type="button"
                role="tab"
                aria-selected={p.providerId === provider?.providerId}
                title={[providerName(p.providerId), p.planLabel, p.accountEmail, p.providerId === thread.providerId && thread.threadId !== null ? "this thread" : null].filter(Boolean).join(" · ")}
                onClick={() => setSelected(p.providerId)}
                className={cn(
                  "inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 text-[11px]",
                  p.providerId === provider?.providerId
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {p.providerId === thread.providerId ? "• " : ""}
                {providerName(p.providerId)}
                {p.weekly ? ` ${Math.round(displayedPercent(p.weekly.usedPercent, remaining))}%` : ""}
              </button>
            ))}
      </div>
      {/* Always mounted and never disabled: a focused button that unmounts or
          becomes disabled drops focus out of the panel. */}
      <button
        type="button"
        aria-label={`Refresh usage. ${updated}`}
        aria-busy={refreshing}
        title={`${updated}. Refresh`}
        onClick={() => {
          if (refreshing) return;
          setRefreshing(true);
          rpc.call("usage_refresh", {}).finally(() => setRefreshing(false));
        }}
        className={iconButton}
      >
        <Icon name="RotateCcw" className={cn("size-3", (refreshing || isFetching) && "animate-spin")} />
      </button>
      <button
        type="button"
        aria-label={configuring ? "Done choosing providers" : "Choose providers to show"}
        aria-pressed={configuring}
        onClick={(event) => {
          // The chips unmount in settings mode; hold focus here so it stays in the panel.
          event.currentTarget.focus({ preventScroll: true });
          setConfiguring((open) => !open);
        }}
        className={iconButton}
      >
        <Icon name={configuring ? "Check" : "Settings"} className="size-3" />
      </button>
    </div>
  );

  // The panel opens above the composer, so keep it short and cap its height
  // (to the space above the bar when given); anything beyond scrolls.
  //
  // Taps inside the panel must not move focus. (With bb's composer popup a
  // focus move closed it; the plugin's own panel doesn't close on focus, but
  // keeping focus put also stops a tap from dismissing the on-screen keyboard
  // and shifting the layout under the panel.) Cancelling the pointer/mouse
  // down keeps focus where it is; buttons still act on click, and scrolling
  // is unaffected.
  const shell = (children: ReactNode) => (
    <div
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
      style={maxHeight === undefined ? undefined : { maxHeight }}
      className={cn("w-full space-y-2 overflow-y-auto px-3 py-2 text-xs", maxHeight === undefined && "max-h-[min(18rem,45vh)]")}
    >
      {displayError ? <p role="alert" className="text-destructive">{displayError}</p> : null}
      {children}
    </div>
  );

  if (configuring) {
    return shell(
      <>
        {header}
        <ProviderVisibilityList providers={data.providers} hidden={hidden} threadProviderId={thread.threadId === null ? null : thread.providerId} />
      </>,
    );
  }
  if (provider === null) {
    return shell(
      <>
        {header}
        <p className="text-muted-foreground">
          {data.providers.length === 0 ? "No provider reports subscription usage." : "Every provider is hidden. Use the settings button to show one."}
        </p>
      </>,
    );
  }

  const pacing = provider.weekly ? computePacing({ ...provider.weekly, nowMs: now, history: provider.history }) : null;
  const tone = pacing ? toneFor(pacing) : "unknown";
  const fiveHour = provider.status === "ok" ? mainFiveHour(provider) : null;
  const fiveHourLimit = fiveHour ? <FiveHourLimit window={fiveHour} now={now} /> : null;
  const otherWindows = [...provider.other.filter((w) => w !== fiveHour), ...provider.scopedWeekly];
  const over = (value: number | null) => (value !== null && value > 100 ? "way-ahead" : undefined);

  return shell(
    <>
      {header}

      {provider.status !== "ok" ? (
        <p className="text-muted-foreground">
          {providerName(provider.providerId)}: {provider.status.replace("_", " ")}
          {provider.message ? ` — ${provider.message}` : ""}
        </p>
      ) : pacing === null ? (
        <>
          <p className="text-muted-foreground">{providerName(provider.providerId)} reports no weekly limit.</p>
          {fiveHourLimit}
        </>
      ) : (
        <>
          {provider.weekly?.model && <p className="text-xs font-medium">{provider.weekly.label}</p>}
          <div className="space-y-1">
            <div className="flex items-baseline gap-1.5 whitespace-nowrap">
              <span className="font-semibold tabular-nums text-foreground">{pct(displayedPercent(pacing.usedPercent, remaining))} {remaining ? "remaining" : "used"}</span>
              <span className={TONE[tone].text}>{PACE_LABEL[pacing.status]}</span>
              {pacing.resetsAtMs === null ? null : (
                <span className="ml-auto truncate text-[11px] text-muted-foreground" title={`Pace marker ${pct(pacing.expectedPercent)} used`}>
                  resets {formatClock(pacing.resetsAtMs)} · {formatDuration(pacing.msUntilReset ?? 0)}
                </span>
              )}
            </div>
            <UsageTrack usedPercent={pacing.usedPercent} expectedPercent={pacing.expectedPercent} tone={tone} />
          </div>

          {fiveHourLimit}

          <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
            <Stat
              label="vs. pace"
              value={pacing.deltaPercent === null ? "—" : `${pacing.deltaPercent >= 0 ? "+" : ""}${pacing.deltaPercent.toFixed(0)} pts`}
              note={pacing.deltaPercent === null ? undefined : pacing.deltaPercent > 0 ? "Using faster than an even pace" : "Headroom banked against an even pace"}
              tone={pacing.status}
            />
            <Stat
              label="Budget"
              value={pacing.dailyBudgetPercent === null ? "—" : `${pacing.dailyBudgetPercent.toFixed(1)}%/d`}
              note="Per remaining day to land at 100% on reset"
            />
            <Stat
              label="At reset"
              value={pct(pacing.projectedPercent)}
              note={`Week-average rate. ${pacing.runOutAtMs === null ? "Won't run out." : `Runs out ${formatClock(pacing.runOutAtMs)}.`}`}
              tone={over(pacing.projectedPercent)}
            />
            <Stat
              label="Last 24h"
              value={pct(pacing.recentProjectedPercent)}
              note={pacing.last24hPercent === null ? "Collecting history (needs a few hours of samples)" : `At reset at the last-24h rate (${pacing.last24hPercent.toFixed(1)}%/day)`}
              tone={over(pacing.recentProjectedPercent)}
            />
          </div>

          <HistoryChart provider={provider} pacing={pacing} now={now} />
        </>
      )}

      {otherWindows.length > 0 ? (
        <div className="space-y-1 border-t border-border pt-1.5">
          {otherWindows.map((w) => {
            const Row = isFiveHour(w) ? FiveHourRow : WindowRow;
            return <Row key={`${w.kind}:${w.model}:${w.label}`} window={w} now={now} />;
          })}
        </div>
      ) : null}

      {data.error ? <p className="text-[10px] text-destructive">Last refresh failed: {data.error}</p> : null}
    </>,
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "weekly-usage",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "weekly-usage-bar", chrome: "bare", component: UsageBanner }],
  });
});
