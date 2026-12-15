/**
 * Regenerates the README screenshots in docs/img/.
 *
 *   npm run shots:readme                 # every shot except those on hold
 *   npm run shots:readme -- hosts active-clients  # only the named shots
 *
 * Each PNG is reduced to a 256-colour palette by compress.py (Python 3 with
 * Pillow and libimagequant; without them the lossless PNG is kept), and the
 * Agents shot also refreshes the website's example view.
 *
 * The console runs from a dedicated local Vite server against the demo fleet in
 * fixtures.ts, so no orchestrator, database or real data is involved. Each
 * page is captured, then composited into a window frame.
 *
 * The terminal shots render the four persona ANSI fixtures: the real
 * terminalui.PrintBootScreen output for a demo ScreenInput, captured under a
 * truecolor PTY. Regenerate those when the wrapper's boot screen changes:
 *   python3 scripts/readme-shots/terminals.py
 */
import { createServer, type ViteDevServer } from "vite";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { ownerStream } from "../../e2e/owner-stream.ts";
import { RUN_ID } from "../../e2e/workflow-fixtures.ts";
import { adminFixture, DEMO_TIME } from "./fixtures.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = resolve(HERE, "../..");
const OUT = resolve(FRONTEND, "../docs/img");
const SCALE = 1.5;

type Scheme = "light" | "dark";

interface Shot {
  name: string;
  title: string;
  /** Admin route under /admin. */
  path?: string;
  scheme?: Scheme;
  viewport?: { width: number; height: number };
  /** Terminal persona instead of a browser page. */
  terminal?: "cdx" | "clx" | "cgx" | "ckx";
  /** Android frames (companion-<name>.png from mobile/android/tools/screens) shown side by side. */
  android?: string[];
  /** Serve lab-01's pending access request (Overview and Hosts tell that story). */
  accessRequest?: boolean;
  /** Also write a scaled WebP copy for the website (path from the repository root). */
  website?: string;
  /** Kept out of a full run; regenerated only when named. The reason is printed. */
  hold?: string;
  prepare?: (page: Page) => Promise<void>;
}

/** Fit the selected project's relationships into the visible map. */
async function focusAtlas(page: Page) {
  await page.getByRole("region", { name: "Relationship map" }).scrollIntoViewIfNeeded();
  await page.locator(".svelte-flow__controls-fitview").click();
  // One step back keeps the map's legend clear of the first node.
  await page.locator(".svelte-flow__controls-zoomout").click();
  await page.waitForTimeout(600);
}

const SHOTS: Shot[] = [
  { name: "overview", title: "Overview", path: "/dashboard", scheme: "dark", viewport: { width: 1440, height: 1200 }, accessRequest: true },
  { name: "overview-light", title: "Overview", path: "/dashboard", viewport: { width: 1440, height: 1200 }, accessRequest: true },
  { name: "cdx-launch", title: "~ — cdx", terminal: "cdx" },
  { name: "clx-launch", title: "~ — clx", terminal: "clx" },
  { name: "cgx-launch", title: "~ — cgx", terminal: "cgx" },
  { name: "ckx-launch", title: "~ — ckx", terminal: "ckx" },
  { name: "hosts", title: "Hosts", path: "/hosts", accessRequest: true },
  { name: "android-companion", title: "Android companion", android: ["inbox-approval-inline", "quotas-normal"] },
  { name: "host-detail", title: "Hosts · lab-01.example.net", path: "/hosts/8", accessRequest: true },
  { name: "active-clients", title: "Agents", path: "/agents?session=33333333-3333-4333-8333-333333333333", viewport: { width: 1440, height: 1050 }, website: "website/assets/sessions.webp", prepare: async (page) => {
    await page.locator("#client-33333333-3333-4333-8333-333333333333").waitFor();
  } },
  { name: "agent-graph", title: "Agents · Connections", path: "/agents?view=graph", viewport: { width: 1440, height: 1050 } },
  { name: "accounts", title: "Accounts · Claude", path: "/accounts?engine=claude", viewport: { width: 1440, height: 1240 }, prepare: async (page) => {
    await page.getByTestId("pace-forecast-toggle").first().click();
    await page.getByTestId("pace-chart-plot").waitFor();
  } },
  { name: "account-rollover", title: "Accounts · Running sessions and distribution policy", path: "/accounts?engine=claude", prepare: async (page) => {
    await page.getByRole("button", { name: "Change policy" }).click();
    await page.getByText("To Reviews", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "Where Claude sessions run" }).evaluate((heading) => {
      window.scrollTo(0, 0);
      const main = heading.closest("main")!;
      main.scrollTop += heading.getBoundingClientRect().top - main.getBoundingClientRect().top - 16;
    });
  } },
  { name: "workflow-run", title: "Workflows · Release verification", path: `/workflows/runs/${RUN_ID}`, prepare: async (page) => {
    await page.getByRole("heading", { name: "Release 42 verification" }).waitFor();
    await page.getByText("Run details", { exact: true }).click();
    await page.getByText("Passed checks (1)", { exact: true }).click();
  } },
  { name: "wake-cron", title: "Wake-ups", path: "/schedules" },
  { name: "remote-sessions", title: "Agents · Remote session", path: "/agents?remote=bbbbbbb1-1111-4111-8111-111111111111", prepare: async (page) => {
    await page.locator("#client-44444444-4444-4444-8444-444444444444").waitFor();
  } },
  { name: "memory-atlas", title: "Memories · Checkout v2", path: "/library?type=memories&view=map&project=checkout-v2&layers=tags", viewport: { width: 1440, height: 1160 }, prepare: focusAtlas },
  { name: "project-board", title: "Projects / checkout-v2", path: "/projects/checkout-v2/board", viewport: { width: 1680, height: 900 },
    hold: "the project board is being replaced (card #3); refresh this image with the new board" },
  { name: "git-director", title: "Git merges · Worktrees", path: "/git-director?view=worktrees" },
  { name: "git-director-merges", title: "Git Director · Merge requests", path: "/git-director?view=merges", prepare: async (page) => {
    await page.getByRole("button", { name: /wait main Both touch/ }).click();
  } },
  { name: "fleet-instructions", title: "Agent rules", path: "/library/agent-rules" },
  { name: "api-access", title: "API keys", path: "/api-keys" },
];

/* ---------- API stubs ---------- */

/** The e2e path fixtures, loaded through Vite once the server is up (their imports omit extensions). */
let e2eFixture: (pathname: string) => Record<string, unknown> = () => ({ status: "ok" });

async function stub(page: Page, unmocked: Set<string>, shared: Set<string>, shot: Shot) {
  // Keep the synthetic event feed open like the real SSE endpoint; a finite
  // route.fulfill stream would immediately display a reconnection warning.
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
    if (new URL(request.url()).pathname === "/admin/agent-sessions/events") {
      return route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\nevent: heartbeat\ndata: {}\n\n" });
    }
    if (!request.headers().accept?.includes("application/json")) return route.continue();
    const url = new URL(request.url());
    let body = adminFixture(url.pathname, url.searchParams, { accessRequest: shot.accessRequest ?? false });
    // Sections the demo fleet does not tell a story about (settings, module
    // switches, counters) come from the e2e fixtures, which use the same
    // neutral data. A path neither knows still fails the capture.
    if (body === undefined) {
      const fallback = e2eFixture(url.pathname.replace(/\/admin\/engines\/active$/, "/admin/engines/state"));
      if (JSON.stringify(fallback) !== JSON.stringify({ status: "ok" })) {
        body = fallback;
        shared.add(url.pathname);
      }
    }
    if (body === undefined) unmocked.add(`${request.method()} ${url.pathname}`);
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(body ?? { status: "ok" }) });
  });

  await page.routeWebSocket("**/admin/ws", ownerStream);
}

/* ---------- capture ---------- */

async function capturePage(browser: Browser, shot: Shot, origin: string): Promise<Buffer> {
  const viewport = shot.viewport ?? { width: 1440, height: 900 };
  const context = await browser.newContext({ viewport, deviceScaleFactor: SCALE, colorScheme: shot.scheme ?? "light", reducedMotion: "reduce", locale: "en-GB", timezoneId: "Europe/Berlin" });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(DEMO_TIME));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const unmocked = new Set<string>();
  const shared = new Set<string>();
  await stub(page, unmocked, shared, shot);
  const url = `${origin}/admin${shot.path}`;
  await page.goto(url);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("h1, h2").first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  // Pages other than the Overview raise a waiting access request as a dialog;
  // the product shot shows the page with the request in its row.
  const asking = page.getByRole("dialog", { name: /is asking for access/ });
  if (await asking.isVisible()) {
    await page.keyboard.press("Escape");
    await asking.waitFor({ state: "hidden" });
  }
  await shot.prepare?.(page);
  if (unmocked.size) throw new Error(`Unmocked API calls: ${[...unmocked].join(", ")}`);
  if (shared.size) console.log(`  ${shot.name}: e2e fixtures served ${[...shared].sort().join(", ")}`);
  await page.evaluate((localOrigin) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      node.textContent = node.textContent!.replaceAll(localOrigin, "https://orchestrator.example.net");
    }
  }, origin);
  // Toasts and the dev-server overlay are noise in a product shot.
  await page.addStyleTag({ content: "[data-sonner-toaster], vite-error-overlay { display: none !important; }" });
  const png = await page.screenshot();
  if (errors.length) throw new Error(`${shot.name}: page errors\n    ${errors.join("\n    ")}`);
  await context.close();
  return png;
}

/* ---------- terminal ---------- */

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Box-drawing and symbol glyphs fall back to another font whose advance
 * differs from the monospace cell, which skews the card's right border.
 * Pinning every non-ASCII glyph to one cell keeps the grid a grid.
 */
function cellHtml(text: string): string {
  // Vertical box strokes stretch over the 1.5 line height, as in a terminal, so the frame has no gaps.
  return escapeHtml(text).replace(/[^\x00-\x7f]/g, (ch) => `<span class="cell${/[│╭╮╰╯├┤]/.test(ch) ? " tall" : ""}">${ch}</span>`);
}

/** SGR subset the boot screen emits: reset, bold, and 24-bit foregrounds. */
function ansiToHtml(ansi: string): string {
  let bold = false;
  let color: string | null = null;
  let html = "";
  const span = (text: string) => {
    if (!text) return;
    const style = [color ? `color:${color}` : "", bold ? "font-weight:700" : ""].filter(Boolean).join(";");
    html += style ? `<span style="${style}">${cellHtml(text)}</span>` : cellHtml(text);
  };
  const parts = ansi.split(/\x1b\[([0-9;]*)m/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      span(parts[i]);
      continue;
    }
    const codes = parts[i].split(";").map(Number);
    for (let j = 0; j < codes.length; j++) {
      const code = codes[j];
      if (code === 0) {
        bold = false;
        color = null;
      } else if (code === 1) bold = true;
      else if (code === 38 && codes[j + 1] === 2) {
        color = `rgb(${codes[j + 2]},${codes[j + 3]},${codes[j + 4]})`;
        j += 4;
      }
    }
  }
  return html;
}

function terminalHtml(persona: "cdx" | "clx" | "cgx" | "ckx"): string {
  const ansi = readFileSync(resolve(HERE, `${persona}.ansi`), "utf8");
  const engine = persona === "cdx" ? "codex" : persona === "clx" ? "claude" : persona === "cgx" ? "grok" : "kimi";
  return `<div class="terminal"><pre><span class="prompt">ada@atlas</span> <span class="path">~/src/checkout</span> <span class="dollar">$</span> ${persona}
${ansiToHtml(ansi)}
<span class="dim">Launching ${engine}…</span></pre></div>`;
}

/* ---------- frame ---------- */

const fontFace = (family: string, file: string) =>
  `@font-face{font-family:"${family}";font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(resolve(FRONTEND, "node_modules", file)).toString("base64")}) format("woff2");}`;

const FONTS =
  fontFace("Inter", "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2") +
  fontFace("JetBrains Mono", "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2");

function frameHtml(shot: Shot, inner: string, width: number, height: number): string {
  const dark = shot.scheme === "dark" || Boolean(shot.terminal);
  return `<!doctype html><html><head><style>
${FONTS}
*{box-sizing:border-box;margin:0}
html,body{width:${width}px;height:${height}px}
body{font-family:Inter,sans-serif;display:grid;place-items:center;overflow:hidden;
  background:
    radial-gradient(60% 70% at 12% 8%, rgba(99,102,241,.55), transparent 60%),
    radial-gradient(55% 60% at 92% 95%, rgba(236,72,153,.35), transparent 60%),
    radial-gradient(40% 50% at 85% 10%, rgba(34,211,238,.25), transparent 60%),
    #0b0d1a;}
body::before{content:"";position:fixed;inset:0;opacity:.35;
  background-image:radial-gradient(rgba(255,255,255,.18) 1px, transparent 1px);background-size:22px 22px;
  mask-image:radial-gradient(70% 70% at 50% 50%, transparent 40%, #000 100%)}
.window{position:relative;border-radius:14px;overflow:hidden;
  background:${dark ? "#0f1220" : "#f6f7fb"};
  box-shadow:0 40px 80px -20px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,${dark ? ".10" : ".35"});}
.bar{height:40px;display:flex;align-items:center;gap:8px;padding:0 16px;
  background:${dark ? "#161a2c" : "#e9ebf3"};border-bottom:1px solid ${dark ? "rgba(255,255,255,.06)" : "rgba(15,23,42,.08)"}}
.dot{width:12px;height:12px;border-radius:50%}
.title{flex:1;text-align:center;margin-right:52px;font-size:13px;font-weight:500;color:${dark ? "#a5abc3" : "#5b6280"}}
.window img{display:block}
.phones{position:relative;display:flex;gap:56px}
.phone{display:block;border-radius:36px;border:10px solid #05060c;box-shadow:0 40px 80px -20px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,.12)}
.terminal{padding:28px 34px 34px;background:#0c0f1b}
pre{font-family:"JetBrains Mono",monospace;font-size:16px;line-height:1.5;color:#e4e7f2;font-variant-ligatures:none}
.cell{display:inline-block;width:1ch;text-align:center;overflow:visible;white-space:pre}
.tall{transform:scaleY(1.25)}
.prompt{color:#34d399;font-weight:700}.path{color:#60a5fa}.dollar{color:#8b90a5}.dim{color:#8b90a5}
</style></head><body>
${shot.android ? inner : `<div class="window">
<div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><span class="title">${escapeHtml(shot.title)}</span></div>
${inner}
</div>`}</body></html>`;
}

/** Phone frames side by side, without a window bar. */
function androidHtml(frames: string[]): string {
  const dir = process.env.ANDROID_FRAMES!;
  return `<div class="phones">${frames.map((name) =>
    `<img class="phone" src="data:image/png;base64,${readFileSync(resolve(dir, `companion-${name}.png`)).toString("base64")}" width="405" height="900">`).join("")}</div>`;
}

async function compose(browser: Browser, shot: Shot, raw: Buffer | null): Promise<void> {
  let width = 1600;
  let height = 1040;
  let inner: string;
  if (shot.android) {
    width = 1100;
    inner = androidHtml(shot.android);
  } else if (shot.terminal) {
    height = 820;
    inner = terminalHtml(shot.terminal);
  } else {
    const viewport = shot.viewport ?? { width: 1440, height: 900 };
    width = viewport.width + 160;
    height = viewport.height + 140;
    inner = `<img src="data:image/png;base64,${raw!.toString("base64")}" width="${viewport.width}" height="${viewport.height}">`;
  }
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SCALE });
  const page = await context.newPage();
  await page.setContent(frameHtml(shot, inner, width, height));
  await page.evaluate(() => document.fonts.ready);
  const file = resolve(OUT, `${shot.name}.png`);
  writeFileSync(file, await page.screenshot());
  await context.close();
  const website = shot.website ? resolve(FRONTEND, "..", shot.website) : null;
  const shrink = spawnSync("python3", ["-I", resolve(HERE, "compress.py"), file, ...(website ? ["--webp", website] : [])], { stdio: "inherit" });
  if (shrink.status !== 0) console.warn(`  ${shot.name}: compress.py exited ${shrink.status}; kept the lossless PNG`);
  console.log(`  wrote docs/img/${shot.name}.png${website ? ` and ${shot.website}` : ""}`);
}

/* ---------- main ---------- */

const only = new Set(process.argv.slice(2));
// Android frames come from the emulator run (docs/android-design.md › Review); without them the shot is skipped.
for (const shot of SHOTS) if (shot.android && !process.env.ANDROID_FRAMES) shot.hold = "set ANDROID_FRAMES to a directory of companion-*.png frames from tools/screens/capture-all.sh";
const selected = SHOTS.filter((shot) => (only.size === 0 && !shot.hold) || (only.has(shot.name) && !(shot.android && !process.env.ANDROID_FRAMES)));
for (const shot of SHOTS) if (only.has(shot.name) && shot.android && !process.env.ANDROID_FRAMES) console.log(`  skipped ${shot.name}: ${shot.hold}`);
for (const shot of SHOTS) if (shot.hold && only.size === 0) console.log(`  skipped ${shot.name}: ${shot.hold}`);
const unknown = [...only].filter((name) => !SHOTS.some((shot) => shot.name === name));
if (unknown.length) throw new Error(`Unknown screenshots: ${unknown.join(", ")}`);
const needsAdmin = selected.some((s) => s.path);

let server: ViteDevServer | undefined;
let origin = "";
let browser: Browser | null = null;
try {
  if (needsAdmin) {
    server = await createServer({ root: FRONTEND, logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Local console has no TCP port");
    origin = `http://127.0.0.1:${address.port}`;
    e2eFixture = ((await server.ssrLoadModule("/e2e/admin-fixtures.ts")) as { fixture: typeof e2eFixture }).fixture;
  }
  browser = await chromium.launch();
  for (const shot of selected) {
    const raw = shot.terminal || shot.android ? null : await capturePage(browser, shot, origin);
    await compose(browser, shot, raw);
  }
} finally {
  await browser?.close();
  await server?.close();
}
