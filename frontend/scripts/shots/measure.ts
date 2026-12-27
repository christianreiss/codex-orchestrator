/**
 * Measurements for the step-3 criteria, taken on the live page of a capture
 * (`npm run shots -- --measure`). Pure reads: nothing here changes the page.
 *
 *   - firstRow: top offset (document px) of the first list row on Hosts and Agents.
 *   - needsYou: whether the Overview's "Needs you" section starts inside the first viewport (its top edge is
 *     on the first screen, which is what the criterion asks) and whether it lies fully inside it.
 *   - overflow: how far `main` and the document are wider than the window (sideways scroll), every capture.
 *   - rows: how many list rows lie above the fold (Hosts, Agents).
 *   - smallTargets: interactive controls smaller than 44x44 CSS px, measured under a coarse pointer.
 */
import type { Page } from "@playwright/test";

export interface Box { x: number; y: number; width: number; height: number }
export interface SmallTarget extends Box { tag: string; role: string | null; name: string; where: string; inline: boolean; inViewport: boolean }
export interface Measure {
  viewport: { width: number; height: number };
  coarsePointer: boolean;
  textScale: number;
  firstRow?: { found: boolean; top: number | null; height: number | null; insideFirstViewport: boolean };
  needsYou?: { found: boolean; top: number | null; bottom: number | null; startsInFirstViewport: boolean; fullyInFirstViewport: boolean };
  overflow: { main: number; document: number; offenders?: string[] };
  rows?: { total: number; fullyAboveFold: number; startingAboveFold: number };
  smallTargets?: { checked: number; small: SmallTarget[] };
}

export const MIN_TARGET = 44;

/** Which measurements apply to a route at a width. Tap targets apply to every capture under a coarse pointer. */
export function wanted(route: string, width: number): { rows: boolean; needsYou: boolean } {
  const list = route === "/admin/hosts" || route === "/admin/agents";
  return { rows: list && (width === 390 || width === 1440), needsYou: route === "/admin/dashboard" && (width === 390 || width === 320) };
}

/** Whether a (route, width) pair belongs in the measure plan at all. 320 px (with 200 % text) is the reflow sweep: every route and state. */
export function inPlan(route: string, variantId: string, width: number): boolean {
  if (width === 390 || width === 320) return true;
  if (width === 1440) return (route === "/admin/hosts" || route === "/admin/agents") && variantId === "default";
  return false;
}

export async function measurePage(page: Page, route: string, width: number, textScale: number): Promise<Measure> {
  const want = wanted(route, width);
  return page.evaluate(({ want, min, textScale }) => {
    const out: Record<string, unknown> = {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      coarsePointer: window.matchMedia("(pointer: coarse)").matches,
      textScale,
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el as HTMLElement).checkVisibility({ visibilityProperty: true });
    };
    const round = (n: number) => Math.round(n * 10) / 10;
    const height = window.innerHeight;

    if (want.rows) {
      const selector = location.pathname.endsWith("/agents")
        ? 'section[aria-label="Conversation list"] li'
        : '[data-host-id]';
      const rows = [...document.querySelectorAll(selector)].filter(visible);
      const first = rows[0]?.getBoundingClientRect();
      out.firstRow = {
        found: !!first, top: first ? round(first.top + window.scrollY) : null, height: first ? round(first.height) : null,
        insideFirstViewport: !!first && first.bottom <= height,
      };
      out.rows = {
        total: rows.length,
        fullyAboveFold: rows.filter((r) => r.getBoundingClientRect().bottom <= height).length,
        startingAboveFold: rows.filter((r) => r.getBoundingClientRect().top < height).length,
      };
    }

    if (want.needsYou) {
      const heading = [...document.querySelectorAll("main h2")].find((h) => h.textContent?.trim() === "Needs you");
      const section = heading?.closest("section");
      const r = section?.getBoundingClientRect();
      out.needsYou = {
        found: !!r, top: r ? round(r.top + window.scrollY) : null, bottom: r ? round(r.bottom + window.scrollY) : null,
        startsInFirstViewport: !!r && r.top >= 0 && r.top < height,
        fullyInFirstViewport: !!r && r.top >= 0 && r.bottom <= height,
      };
    }

    const main = document.querySelector("main");
    out.overflow = {
      main: main ? Math.max(0, main.scrollWidth - main.clientWidth) : 0,
      document: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
    const sideways = out.overflow as { main: number; document: number; offenders?: string[] };
    if (main && Math.max(sideways.main, sideways.document) > 2) {
      // The innermost elements past the right edge that no scroll region of their own contains:
      // what makes the page scroll, so a reader need not write a probe.
      const edge = main.getBoundingClientRect().right + 1;
      const scrolls = (el: Element) => { const o = getComputedStyle(el).overflowX; return o === "auto" || o === "scroll" || o === "hidden" || o === "clip"; };
      const past = [...main.querySelectorAll("*")].filter((el) => {
        if (el.getBoundingClientRect().right <= edge || !visible(el)) return false;
        for (let up = el.parentElement; up && up !== main; up = up.parentElement) if (scrolls(up)) return false;
        return true;
      });
      const outer = new Set<Element>();
      for (const el of past) for (let up = el.parentElement; up && up !== main && !outer.has(up); up = up.parentElement) outer.add(up);
      sideways.offenders = past.filter((el) => !outer.has(el)).slice(0, 6).map((el) => {
        const r = el.getBoundingClientRect();
        const cls = typeof el.className === "string" ? el.className.split(/\s+/).slice(0, 4).join(".") : "";
        return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""} right=${round(r.right)} w=${round(r.width)} "${(el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 32)}"`;
      });
    }

    if ((out.coarsePointer as boolean)) {
      const selector = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="checkbox"], [role="switch"], [role="radio"], [role="option"], [role="combobox"], [tabindex]:not([tabindex="-1"])';
      const all = [...document.querySelectorAll(selector)].filter((el) => !el.parentElement?.closest(selector) || el.matches("input, select, textarea"));
      const small: Record<string, unknown>[] = [];
      let checked = 0;
      for (const el of all) {
        if (!visible(el) || el.closest('[aria-hidden="true"], [inert]')) continue;
        const style = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.width <= 1 && r.height <= 1) continue; // sr-only
        if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.pointerEvents === "none") continue;
        checked++;
        // A name that covers its row (`after:absolute after:inset-0`) is as large a target as the row.
        const cover = getComputedStyle(el, "::after");
        const covers = cover.content !== "none" && cover.position === "absolute" && cover.pointerEvents !== "none";
        const wide = Math.max(r.width, covers ? parseFloat(cover.width) || 0 : 0);
        const high = Math.max(r.height, covers ? parseFloat(cover.height) || 0 : 0);
        if (wide >= min && high >= min) continue;
        const text = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("title") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim();
        const landmark = el.closest("[aria-label], [role=dialog], nav, header, main, aside, section, form");
        const inline = el.tagName === "A" && style.display === "inline" && !!el.parentElement && (el.parentElement.textContent ?? "").trim().length > (el.textContent ?? "").trim().length;
        small.push({
          x: round(r.x), y: round(r.y + window.scrollY), width: round(wide), height: round(high),
          tag: el.tagName.toLowerCase(), role: el.getAttribute("role"), name: text.slice(0, 48),
          where: landmark ? `${landmark.tagName.toLowerCase()}${landmark.getAttribute("aria-label") ? `[${landmark.getAttribute("aria-label")}]` : ""}` : "body",
          inline, inViewport: r.top < height && r.bottom > 0,
        });
      }
      out.smallTargets = { checked, small };
    }
    return out;
  }, { want, min: MIN_TARGET, textScale }) as Promise<Measure>;
}

export interface MeasuredCapture { route: string; state: string; theme: string; width: number; measure: Measure }

/** The numbers the review compares: one object, readable without opening the captures. */
export function summarize(captures: MeasuredCapture[], context: Record<string, unknown>) {
  const pick = (route: string, width: number, state = "default") => captures.find((c) => c.route === route && c.width === width && c.state === state && c.theme === "light");
  const smallByRoute: Record<string, { controls: number; small: number; smallNotInline: number }> = {};
  for (const c of captures.filter((x) => x.width === 390 && x.measure.smallTargets && x.theme === "light")) {
    const s = c.measure.smallTargets!;
    const key = c.state === "default" ? c.route : `${c.route} [${c.state}]`;
    smallByRoute[key] = { controls: s.checked, small: s.small.length, smallNotInline: s.small.filter((t) => !t.inline).length };
  }
  const headline = ["default", "many-signals", "all-clear"];
  const defaults = Object.entries(smallByRoute).filter(([k]) => !k.includes("["));
  const all = Object.entries(smallByRoute);
  const label = (c: MeasuredCapture) => (c.state === "default" ? c.route : `${c.route} [${c.state}]`);
  const at320 = captures.filter((c) => c.width === 320 && c.theme === "light");
  const overflowing = at320.filter((c) => Math.max(c.measure.overflow?.main ?? 0, c.measure.overflow?.document ?? 0) > 2);
  const smallList = (width: number) => captures.filter((c) => c.width === width && c.theme === "light" && c.measure.smallTargets)
    .flatMap((c) => c.measure.smallTargets!.small.filter((t) => !t.inline).map((t) => ({ at: label(c), name: t.name, tag: t.tag, where: t.where, width: t.width, height: t.height })));
  return {
    ...context,
    overflowAt320With200PercentText: {
      capturesMeasured: at320.length,
      routes: new Set(at320.map((c) => c.route)).size,
      overflowing: overflowing.length,
      worst: overflowing.sort((a, b) => Math.max(b.measure.overflow.main, b.measure.overflow.document) - Math.max(a.measure.overflow.main, a.measure.overflow.document))
        .map((c) => ({ at: label(c), main: c.measure.overflow.main, document: c.measure.overflow.document })),
    },
    firstRowTopAt390: { hosts: pick("/admin/hosts", 390)?.measure.firstRow ?? null, agents: pick("/admin/agents", 390)?.measure.firstRow ?? null },
    needsYouInFirstViewport: {
      "390x844": captures.filter((c) => c.route === "/admin/dashboard" && c.width === 390 && c.measure.needsYou && headline.includes(c.state)).map((c) => ({ state: c.state, ...c.measure.needsYou })),
      "320 at 200% text": captures.filter((c) => c.route === "/admin/dashboard" && c.width === 320 && c.measure.needsYou && headline.includes(c.state)).map((c) => ({ state: c.state, ...c.measure.needsYou })),
    },
    rowsAboveFoldAt1440x900: { hosts: pick("/admin/hosts", 1440)?.measure.rows ?? null, agents: pick("/admin/agents", 1440)?.measure.rows ?? null },
    smallTargetsAt390Coarse: {
      statesMeasured: Object.keys(smallByRoute).length,
      routesDefaultState: defaults.length,
      controlsInDefaultStates: defaults.reduce((a, [, v]) => a + v.controls, 0),
      smallInDefaultStates: defaults.reduce((a, [, v]) => a + v.small, 0),
      smallNotInlineInDefaultStates: defaults.reduce((a, [, v]) => a + v.smallNotInline, 0),
      worstRoutes: defaults.sort(([, a], [, b]) => b.smallNotInline - a.smallNotInline).slice(0, 12).map(([route, v]) => ({ route, ...v })),
      controlsInAllStates: all.reduce((a, [, v]) => a + v.controls, 0),
      smallNotInlineInAllStates: all.reduce((a, [, v]) => a + v.smallNotInline, 0),
      smallNotInlineList: smallList(390),
      byState: smallByRoute,
    },
    smallTargetsAt320Coarse200PercentText: { smallNotInlineInAllStates: smallList(320).length, smallNotInlineList: smallList(320) },
  };
}
