/**
 * Console capture matrix: every route x state variant x theme x width, against
 * the demo fleet only (no orchestrator, database or real data).
 *
 *   npm run shots -- --out /some/dir                  # everything
 *   npm run shots -- --only dashboard --widths 1440   # a subset (substring of route or variant id)
 *   npm run shots -- --no-build                       # reuse build/ from an earlier run
 *
 *   npm run shots -- --measure --out /some/dir        # step-3 measurements, see below
 *
 * Options: --out DIR, --only TEXT[,TEXT], --widths 390,768,1440, --themes light,dark,
 * --concurrency N, --viewport-only (do not grow the window to the page), --no-build,
 * --browser chromium|firefox|webkit, --origin URL (a build that is served already).
 *
 * WebKit is Safari's engine; where it is not packaged, run this script in Playwright's container image.
 *
 * Output: <out>/<route>/<variant>-<theme>-<width>.png, <out>/index.html with one
 * contact sheet per width and theme (sheet-<width>-<theme>.html), report.md and
 * report.json (unmocked API calls, answers served by the e2e fixtures instead of
 * the demo fleet, states not reached, page errors, overflow).
 *
 * --measure takes numbers instead of a matrix: at 390x844 under a coarse pointer (touch, mobile) the top
 * offset of the first list row on Hosts and Agents and every control under 44x44 px; at 320 px with 200 %
 * text (root font size doubled) every route and state for sideways overflow, and whether "Needs you" starts
 * (and lies fully) inside the first viewport, also at 390x844; at
 * 1440x900 the rows above the fold on Hosts and Agents. It writes <name>.measure.json beside each capture
 * and measure.json (summary plus every capture) at the top; widths default to 320,390,1440, themes to light.
 *
 * Answers come from the README demo fleet (../readme-shots/fixtures.ts), then from
 * the e2e fixtures (../../e2e/admin-fixtures.ts); a read neither knows is answered
 * {status:"ok"} and listed, never fatal. The clock is fixed at the fleet's demo time.
 */
import { createServer, preview } from "vite";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type BrowserContext } from "@playwright/test";
import { ownerStream } from "../../e2e/owner-stream.ts";
import { adminFixture, DEMO_TIME } from "../readme-shots/fixtures.ts";
import { inPlan, measurePage, summarize, type Measure } from "./measure.ts";
import { HOLD, NOT_REACHED, routes, SIGNED_OUT, unauthenticated, variantsFor, type Reply, type Variant } from "./states.ts";

const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HEIGHTS: Record<number, number> = { 320: 844, 390: 844, 768: 1024, 1440: 900, 1920: 1080 };
/**
 * How tall a capture may grow. 320 px is the reflow sweep (200 % text in --measure), so its page is
 * captured whole (C-15); Chromium's largest surface is 16384 px. A page still taller is flagged "cut".
 */
const MAX_HEIGHT = 2600;
const maxHeight = (width: number) => (width <= 320 ? 16000 : MAX_HEIGHT);

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const OUT = resolve(arg("out", join(tmpdir(), "console-shots"))!);
const MEASURE = flag("measure");
const WIDTHS = arg("widths", MEASURE ? "320,390,1440" : "390,768,1440")!.split(",").map(Number);
const THEMES = arg("themes", MEASURE ? "light" : "light,dark")!.split(",") as ("light" | "dark")[];
const ONLY = arg("only")?.split(",") ?? [];
const CONCURRENCY = Number(arg("concurrency", "8"));
const BROWSER = { chromium, firefox, webkit }[arg("browser", "chromium")!];
if (!BROWSER) throw new Error("--browser takes chromium, firefox or webkit");
const SERVED = arg("origin");

interface Shot { route: string; variant: Variant; url: string; signedOut: boolean }
interface Result {
  route: string; state: string; theme: string; width: number; file: string; height: number;
  /** The page was taller than the height cap: the capture ends before the page does. */
  cut?: boolean;
  unmocked: string[]; fallback: string[]; errors: string[]; overflow: number; h1: number; reached: boolean | null; measure?: Measure; failed?: string;
}

const slug = (route: string) => route.replace(/^\/admin\/?/, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "") || "root";

function plan(): Shot[] {
  const base: Variant = { id: "default" };
  const shots: Shot[] = [];
  for (const route of routes()) {
    for (const variant of [base, ...variantsFor(route)]) {
      if (ONLY.length && !ONLY.some((t) => route.includes(t) || variant.id.includes(t))) continue;
      shots.push({ route, variant, url: variant.url ?? route, signedOut: variant.signedOut ?? SIGNED_OUT.has(route) });
    }
  }
  return shots;
}

/* ---------- answers ---------- */

type Fixture = (pathname: string) => Record<string, unknown>;
type BoardFixture = (pathname: string, body: unknown, data?: undefined, options?: { inbox?: "full" | "empty" }) => Record<string, unknown> | undefined;
/** The project board's op routes (POST reads), answered from the shared board fixture with its full inbox. */
let boardOps: BoardFixture = () => undefined;

async function loadE2eFixture(): Promise<Fixture> {
  // The e2e fixtures import without file extensions, so they go through Vite's module loader.
  const vite = await createServer({ root: FRONTEND, configFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } });
  const module = (await vite.ssrLoadModule("/e2e/admin-fixtures.ts")) as { fixture: Fixture };
  boardOps = ((await vite.ssrLoadModule("/e2e/board-fixture.ts")) as { boardFixture: BoardFixture }).boardFixture;
  return module.fixture;
}

function layered(e2e: Fixture, pathname: string, search: URLSearchParams): { body: unknown; layer: "demo" | "e2e" | "none" } {
  const demo = adminFixture(pathname, search);
  if (demo !== undefined) return { body: demo, layer: "demo" };
  const fallback = e2e(pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state"));
  const empty = Object.keys(fallback).length === 1 && fallback.status === "ok";
  return empty ? { body: fallback, layer: "none" } : { body: fallback, layer: "e2e" };
}

/* ---------- one capture ---------- */

async function capture(context: BrowserContext, origin: string, e2e: Fixture, shot: Shot, theme: string, width: number, textScale: number): Promise<Result> {
  const file = join(slug(shot.route), `${shot.variant.id}-${theme}-${width}.png`);
  const result: Result = { route: shot.route, state: shot.variant.id, theme, width, file, height: HEIGHTS[width] ?? 900, unmocked: [], fallback: [], errors: [], overflow: 0, h1: 0, reached: null };
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width, height: result.height });
    page.on("pageerror", (error) => result.errors.push(error.message));
    await page.addInitScript(() => {
      class DemoEventSource extends EventTarget {
        readyState = 1;
        constructor(_url: string) {
          super();
          setTimeout(() => this.dispatchEvent(new Event("open")), 0);
        }
        close() { this.readyState = 2; }
      }
      Object.defineProperty(window, "EventSource", { value: DemoEventSource });
    });
    await page.route("**/admin/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/admin/agent-sessions/events") return route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\nevent: heartbeat\ndata: {}\n\n" });
      if (!request.headers().accept?.includes("application/json")) return route.continue();
      const method = request.method();
      const base = (path?: string) => layered(e2e, path ?? url.pathname, url.searchParams).body;
      let reply: Reply | typeof HOLD | undefined;
      if (shot.signedOut && url.pathname === "/admin/auth/status") reply = unauthenticated;
      reply ??= shot.variant.respond?.(url.pathname, method, url.searchParams, base);
      if (!reply && url.pathname.startsWith("/admin/board/op/")) {
        let input: unknown;
        try { input = request.postDataJSON(); } catch { input = undefined; }
        const answer = boardOps(url.pathname, input, undefined, { inbox: "full" });
        if (answer) reply = { body: answer };
      }
      if (reply === HOLD) {
        await new Promise<void>((done) => page.once("close", () => done()));
        return route.abort().catch(() => {});
      }
      if (!reply) {
        if (method !== "GET") reply = { body: { status: "ok" } };
        else {
          const found = layered(e2e, url.pathname, url.searchParams);
          if (found.layer === "none") result.unmocked.push(url.pathname);
          if (found.layer === "e2e") result.fallback.push(url.pathname);
          reply = { body: found.body };
        }
      }
      return route.fulfill({ status: reply.status ?? 200, contentType: "application/json", body: JSON.stringify(reply.body) });
    });
    await page.routeWebSocket("**/admin/ws", ownerStream);

    await page.goto(`${origin}${shot.url}`, { waitUntil: "domcontentloaded" });
    // 320 px is measured with text at 200 %: the root font size doubles, which is what a text-size setting does to rem.
    if (textScale !== 1) await page.addStyleTag({ content: `html { font-size: ${textScale * 100}% !important; }` });
    if (shot.variant.id === "loading") await page.waitForTimeout(1500);
    else {
      await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
      await page.locator("h1, h2").first().waitFor({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(500);
    }
    await shot.variant.act?.(page);
    if (shot.variant.reached) result.reached = await shot.variant.reached(page).catch(() => false);
    if (MEASURE) {
      // Before the window grows to the page: the fold is the real viewport.
      result.measure = await measurePage(page, shot.route, width, textScale);
      const sidecar = join(OUT, file.replace(/\.png$/, ".measure.json"));
      mkdirSync(dirname(sidecar), { recursive: true });
      writeFileSync(sidecar, JSON.stringify(result.measure, null, 1));
    }
    await page.evaluate((localOrigin) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) node.textContent = node.textContent!.replaceAll(localOrigin, "https://orchestrator.example.net");
    }, origin);
    await page.addStyleTag({ content: "[data-sonner-toaster], vite-error-overlay { display: none !important; }" });
    const measured = await page.evaluate(() => {
      const main = document.querySelector("main");
      return { overflow: main ? main.scrollWidth - main.clientWidth : 0, grow: main ? main.scrollHeight - main.clientHeight : 0, h1: document.querySelectorAll("h1").length };
    });
    result.overflow = measured.overflow;
    result.h1 = measured.h1;
    if (!flag("viewport-only") && measured.grow > 0) {
      result.cut = result.height + measured.grow > maxHeight(width);
      result.height = Math.min(result.height + measured.grow, maxHeight(width));
      await page.setViewportSize({ width, height: result.height });
      await page.waitForTimeout(250);
    }
    mkdirSync(dirname(join(OUT, file)), { recursive: true });
    await page.screenshot({ path: join(OUT, file), animations: "disabled" });
  } catch (error) {
    result.failed = error instanceof Error ? error.message.split("\n")[0] : String(error);
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
  result.unmocked = [...new Set(result.unmocked)];
  result.fallback = [...new Set(result.fallback)];
  return result;
}

/* ---------- sheets and report ---------- */

const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function flags(r: Result): string {
  const marks = [
    r.failed ? `failed: ${r.failed}` : "", r.unmocked.length ? `${r.unmocked.length} unmocked` : "", r.errors.length ? `${r.errors.length} page errors` : "",
    r.overflow > 2 ? `overflow ${r.overflow}px` : "", r.cut ? `cut at ${r.height}px` : "", r.h1 !== 1 && !r.failed ? `${r.h1} h1` : "", r.reached === false ? "state not reached" : "",
  ].filter(Boolean);
  return marks.length ? `<span class="warn">${esc(marks.join(" · "))}</span>` : "";
}

function sheet(results: Result[], width: number, theme: string): string {
  const cards = results
    .filter((r) => r.width === width && r.theme === theme)
    .sort((a, b) => a.route.localeCompare(b.route) || a.state.localeCompare(b.state))
    .map((r) => `<figure><a href="${r.file}"><img loading="lazy" src="${r.file}" alt="${esc(r.route)} ${esc(r.state)}"></a><figcaption><b>${esc(r.route)}</b> · ${esc(r.state)} ${flags(r)}</figcaption></figure>`)
    .join("\n");
  const column = width >= 1440 ? 640 : width >= 768 ? 380 : 220;
  return `<!doctype html><meta charset="utf-8"><title>Console ${width}px ${theme}</title><style>
body{font:13px/1.4 system-ui,sans-serif;margin:16px;background:#e5e7eb;color:#111}
h1{font-size:16px}.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(${column}px,1fr));align-items:start}
figure{margin:0;background:#fff;padding:8px;border-radius:6px}img{width:100%;height:auto;display:block;border:1px solid #cbd5e1}
figcaption{margin-top:6px;word-break:break-word}.warn{color:#b91c1c}</style>
<h1>Console at ${width}px, ${theme} (${results.filter((r) => r.width === width && r.theme === theme).length} captures) <a href="index.html">all sheets</a></h1><div class="grid">${cards}</div>`;
}

function writeOutputs(results: Result[]): void {
  if (MEASURE) {
    const measured = results.filter((r) => r.measure).map((r) => ({ route: r.route, state: r.state, theme: r.theme, width: r.width, measure: r.measure! }));
    const summary = summarize(measured, { generated: new Date().toISOString(), widths: WIDTHS, textScaleAt320: 2, pointerAt390and320: "coarse (hasTouch, isMobile)", clock: DEMO_TIME });
    writeFileSync(join(OUT, "measure.json"), JSON.stringify({ summary, captures: measured }, null, 1));
  }
  const links: string[] = [];
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      writeFileSync(join(OUT, `sheet-${width}-${theme}.html`), sheet(results, width, theme));
      links.push(`<li><a href="sheet-${width}-${theme}.html">${width}px ${theme}</a></li>`);
    }
  }
  writeFileSync(join(OUT, "index.html"), `<!doctype html><meta charset="utf-8"><title>Console captures</title><h1>Console captures</h1><ul>${links.join("")}</ul><p><a href="report.md">report.md</a></p>`);
  writeFileSync(join(OUT, "report.json"), JSON.stringify(results, null, 1));

  const group = (pick: (r: Result) => string[]) => {
    const map = new Map<string, Set<string>>();
    for (const r of results) for (const key of pick(r)) (map.get(key) ?? map.set(key, new Set()).get(key)!).add(`${r.route} [${r.state}]`);
    return [...map].sort(([a], [b]) => a.localeCompare(b)).map(([key, on]) => `- \`${key}\` (${on.size} screens): ${[...on].slice(0, 4).join("; ")}${on.size > 4 ? "; ..." : ""}`);
  };
  const once = (rows: Result[]) => [...new Set(rows.map((r) => `${r.route} [${r.state}]`))].sort().map((x) => `- ${x}`);
  const notReached = once(results.filter((r) => r.reached === false));
  const failed = results.filter((r) => r.failed);
  // The header says what this run captured, from the results, not from the defaults (C-15).
  const captured = <T,>(pick: (r: Result) => T) => [...new Set(results.filter((r) => !r.failed).map(pick))];
  const widths = (captured((r) => r.width) as number[]).sort((a, b) => a - b);
  const themes = captured((r) => r.theme);
  const describeWidth = (width: number) => !MEASURE ? `${width} px`
    : width === 320 ? "320 px with 200 % text and a coarse pointer (reflow: every route and state)"
    : width === 390 ? "390 px with a coarse pointer (touch targets, first list row, Needs you in the first screen)"
    : width === 1440 ? "1440 px (rows above the fold)" : `${width} px`;
  const missingWidths = [320, 1920].filter((w) => !widths.includes(w));
  const lines = [
    `# Console ${MEASURE ? "measure" : "capture"} report`, "",
    `${results.length - failed.length} captures of ${new Set(results.map((r) => r.route)).size} routes. Clock fixed at ${DEMO_TIME}.`, "",
    `Widths: ${widths.map(describeWidth).join("; ") || "none"}.`, "",
    `Themes: ${themes.join(", ") || "none"}${MEASURE && themes.length === 1 ? " (the measure pass checks layout, which the theme does not change)" : ""}.`, "",
    `Pages are captured whole up to ${MAX_HEIGHT} px, at 320 px up to ${maxHeight(320)} px.`, "",
    `## Captures cut at the height cap`, "", ...(results.some((r) => r.cut) ? [...new Set(results.filter((r) => r.cut).map((r) => `${r.route} [${r.state}] at ${r.width} px`))].sort().map((x) => `- ${x}`) : ["- none"]), "",
    `## Unmocked API calls (neither the demo fleet nor the e2e fixtures answer; served {status:"ok"})`, "", ...(group((r) => r.unmocked).length ? group((r) => r.unmocked) : ["- none"]), "",
    `## Answered by the e2e fixtures (not the demo fleet; thin or differently named data)`, "", ...group((r) => r.fallback), "",
    `## States declared but not reached`, "", ...(notReached.length ? notReached : ["- none"]), "",
    `## States this pass did not build`, "", ...NOT_REACHED.map((x) => `- ${x}`),
    ...(missingWidths.length ? [`- Widths ${missingWidths.join(" and ")} (DESIGN section 11 names them); pass --widths to add them.`] : []), "",
    `## Page errors`, "", ...(once(results.filter((r) => r.errors.length)).length ? once(results.filter((r) => r.errors.length)) : ["- none"]), "",
    `## Horizontal overflow (main wider than the window by more than 2 px)`, "", ...(once(results.filter((r) => r.overflow > 2)).length ? once(results.filter((r) => r.overflow > 2)) : ["- none"]), "",
    `## Not exactly one h1 (outside loading/error states this is a finding)`, "", ...(once(results.filter((r) => r.h1 !== 1 && !r.failed && !["loading", "error-500", "denied-403"].includes(r.state))).slice(0, 80)), "",
    `## Capture failures`, "", ...(failed.length ? failed.map((r) => `- ${r.file}: ${r.failed}`) : ["- none"]), "",
  ];
  writeFileSync(join(OUT, "report.md"), lines.join("\n"));
}

/* ---------- main ---------- */

mkdirSync(OUT, { recursive: true });
const shots = plan();
if (!shots.length) throw new Error("No capture matches --only");
if (!SERVED && !flag("no-build")) {
  const build = spawnSync("npm", ["run", "build"], { cwd: FRONTEND, stdio: ["ignore", "ignore", "inherit"] });
  if (build.status !== 0) throw new Error("npm run build failed");
}
const e2e = await loadE2eFixture();
const server = SERVED ? null : await preview({ root: FRONTEND, logLevel: "silent", preview: { host: "127.0.0.1", port: 0, strictPort: false, open: false } });
const address = server?.httpServer.address();
if (server && (!address || typeof address === "string")) throw new Error("preview has no TCP port");
const origin = SERVED ?? `http://127.0.0.1:${(address as { port: number }).port}`;
const browser = await BROWSER.launch();
const results: Result[] = [];
const total = shots.length * WIDTHS.length * THEMES.length;
console.error(`${shots.length} states x ${WIDTHS.length} widths x ${THEMES.length} themes (at most ${total} captures) -> ${OUT}`);
try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const coarse = MEASURE && width <= 390;
      const textScale = MEASURE && width === 320 ? 2 : 1;
      const context = await browser.newContext({ viewport: { width, height: HEIGHTS[width] ?? 900 }, colorScheme: theme, reducedMotion: "reduce", locale: "en-GB", timezoneId: "Europe/Berlin", ...(coarse ? { hasTouch: true, isMobile: true } : {}) });
      await context.clock.setFixedTime(new Date(DEMO_TIME));
      await context.addInitScript((value) => localStorage.setItem("codex.theme", value), theme);
      const queue = shots.filter((shot) => (!shot.variant.maxWidth || width <= shot.variant.maxWidth) && (!MEASURE || inPlan(shot.route, shot.variant.id, width)));
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        for (let shot = queue.shift(); shot; shot = queue.shift()) {
          results.push(await capture(context, origin, e2e, shot, theme, width, textScale));
          if (results.length % 50 === 0) console.error(`  ${results.length}/${total}`);
        }
      }));
      await context.close();
    }
  }
} finally {
  await browser.close();
  if (server) await new Promise((done) => server.httpServer.close(done));
}
writeOutputs(results);
console.error(`wrote ${results.length} captures, ${results.filter((r) => r.failed).length} failed. Open ${join(OUT, "index.html")}`);
process.exit(0);
