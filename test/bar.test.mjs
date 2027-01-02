// Build with bb plugin build . before running: renders the built bar to HTML.
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as reactDom from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";

const now = Date.now();
Date.now = () => now;
const iso = (ms) => new Date(now + ms).toISOString();
let snapshot;
let showRemaining = false;
let showProviderIcon = true;
const join = (...classes) => classes.flat(9).filter(Boolean).join(" ");
globalThis.__bbPluginRuntime = {
  react: React, reactDom, jsxRuntime, clsx: Object.assign(join, { clsx: join }),
  tailwindMerge: { twMerge: join, extendTailwindMerge: () => join },
  pluginSdkApp: {
    definePluginApp: (setup) => setup,
    experimental_ProviderIcon: ({ className }) => React.createElement("i", { className }),
    experimental_Icon: () => null,
    experimental_useProviders: () => ({ providers: [] }),
    experimental_useRpcQuery: () => ({ data: snapshot }),
    experimental_useSidebarThreads: () => ({ threads: [] }),
    useComposer: () => ({ scope: { kind: "new-thread" }, selection: { providerId: "p", model: null } }),
    useRpc: () => ({}),
    useSdk: () => ({}),
    useSettings: () => ({ values: { showRemaining, showProviderIcon } }),
  },
};
const { default: setup } = await import("../dist/app.js");
let Banner;
setup({ composer: { customize: ({ banners }) => { Banner = banners[0].component; } } });

function bar(other, weekly = { label: "Weekly limit", model: null, kind: "weekly", usedPercent: 40, resetsAt: iso(3 * 86_400_000) }) {
  snapshot = { fetchedAt: now, error: null, hiddenProviders: [], providers: [
    { providerId: "p", status: "ok", message: null, accountEmail: null, planLabel: null, weekly, scopedWeekly: [], other, history: [] },
  ] };
  return renderToStaticMarkup(React.createElement(Banner));
}
const five = (usedPercent, resetsAt = iso(3_600_000)) => ({ label: "5-hour limit", model: null, kind: "five-hour", usedPercent, resetsAt });

test("shows the amount left, whatever the weekly setting", () => {
  for (const setting of [false, true]) {
    showRemaining = setting;
    const html = bar([five(24)]);
    assert.match(html, /5h 76%/);
    assert.match(html, /aria-label="[^"]*, 5-hour limit 76% left\./);
    assert.match(html, /stroke-dasharray="76 100"/);
  }
  showRemaining = false;
});
test("colours the mark at 25% and 10% left", () => {
  const mark = (used) => /<span class="([^"]*)">5h /.exec(bar([five(used)]))[1];
  assert.match(mark(74), /text-foreground/);
  assert.match(mark(75), /text-amber/);
  assert.match(mark(89.6), /text-amber/);
  assert.match(mark(90), /text-destructive/);
});
test("rings the logo before the week, or draws a small ring without one", () => {
  assert.match(bar([five(24)]), /size-5"><svg.*<\/svg><i class="size-\[11px\][^>]*><\/i><\/span>.*5h 76%.*bg-border.*Week/);
  showProviderIcon = false;
  const html = bar([five(24)]);
  showProviderIcon = true;
  assert.match(html, /size-\[13px\]"><svg.*<\/svg><\/span>.*5h 76%.*bg-border.*Week/);
  assert.doesNotMatch(html, /<i /);
});
test("draws an empty red ring at 0% left", () => {
  const html = bar([five(100)]);
  assert.match(html, /5h 0%/);
  assert.doesNotMatch(html, /stroke-dasharray/);
});
test("leaves the bar as it was without a current 5-hour reading", () => {
  const plain = bar([]);
  assert.doesNotMatch(plain, /5h|5-hour|@container|bg-border/);
  assert.match(plain, /<i class="size-3\.5 shrink-0">/);
  assert.equal(bar([five(24, iso(-60_000))]), plain);
});
test("still shows no bar without a weekly limit", () => {
  assert.doesNotMatch(bar([five(24)], null), /<button/);
});
