/**
 * Regenerates the README screenshots in docs/img/.
 *
 *   npm run shots:readme                 # every shot
 *   npm run shots:readme -- hosts active-clients  # only the named shots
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
  prepare?: (page: Page) => Promise<void>;
}

/** Fit the selected project's relationships into the visible map. */
async function focusAtlas(page: Page) {
  await page.getByRole("region", { name: "Relationship map" }).scrollIntoViewIfNeeded();
  await page.locator(".svelte-flow__controls-fitview").click();
  await page.waitForTimeout(600);
}

const SHOTS: Shot[] = [
  { name: "overview", title: "Overview", path: "/dashboard", scheme: "dark", viewport: { width: 1440, height: 1200 } },
  { name: "overview-light", title: "Overview", path: "/dashboard", viewport: { width: 1440, height: 1200 } },
  { name: "cdx-launch", title: "~ — cdx", terminal: "cdx" },
  { name: "clx-launch", title: "~ — clx", terminal: "clx" },
  { name: "cgx-launch", title: "~ — cgx", terminal: "cgx" },
  { name: "ckx-launch", title: "~ — ckx", terminal: "ckx" },
  { name: "hosts", title: "Hosts", path: "/hosts" },
  { name: "active-clients", title: "Agents", path: "/agents?session=33333333-3333-4333-8333-333333333333", viewport: { width: 1440, height: 1050 }, prepare: async (page) => {
    await page.locator("#client-33333333-3333-4333-8333-333333333333").waitFor();
  } },
  { name: "agent-graph", title: "Agents · Connections", path: "/agents?view=graph", viewport: { width: 1440, height: 1050 } },
  { name: "accounts", title: "Accounts · Claude", path: "/accounts?engine=claude", viewport: { width: 1440, height: 1240 }, prepare: async (page) => {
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
  { name: "memory-atlas", title: "Memories · Checkout v2", path: "/library?type=memories&view=map&project=checkout-v2&layers=tags", scheme: "dark", viewport: { width: 1440, height: 1160 }, prepare: focusAtlas },
  { name: "project-board", title: "Projects / checkout-v2", path: "/projects/checkout-v2/board", viewport: { width: 1680, height: 900 } },
  { name: "git-director", title: "Git merges · Worktrees", path: "/git-director?view=worktrees" },
  { name: "git-director-merges", title: "Git Director · Merge requests", path: "/git-director?view=merges", prepare: async (page) => {
    await page.getByRole("button", { name: /wait main Both touch/ }).click();
  } },
  { name: "fleet-instructions", title: "Agent rules", path: "/library/agent-rules" },
  { name: "api-access", title: "API keys", path: "/api-keys" },
];

/* ---------- API stubs ---------- */

async function stub(page: Page, unmocked: Set<string>) {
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
    const body = adminFixture(url.pathname, url.searchParams);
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
  await stub(page, unmocked);
  const url = `${origin}/admin${shot.path}`;
  await page.goto(url);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("h1, h2").first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  await shot.prepare?.(page);
  if (unmocked.size) throw new Error(`Unmocked API calls: ${[...unmocked].join(", ")}`);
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
  return escapeHtml(text).replace(/[^\x00-\x7f]/g, (ch) => `<span class="cell">${ch}</span>`);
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
.terminal{padding:28px 34px 34px;background:#0c0f1b}
pre{font-family:"JetBrains Mono",monospace;font-size:16px;line-height:1.5;color:#e4e7f2;font-variant-ligatures:none}
.cell{display:inline-block;width:1ch;text-align:center;overflow:visible;white-space:pre}
.prompt{color:#34d399;font-weight:700}.path{color:#60a5fa}.dollar{color:#8b90a5}.dim{color:#8b90a5}
</style></head><body>
<div class="window">
<div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><span class="title">${escapeHtml(shot.title)}</span></div>
${inner}
</div></body></html>`;
}

async function compose(browser: Browser, shot: Shot, raw: Buffer | null): Promise<void> {
  let width = 1600;
  let height = 1040;
  let inner: string;
  if (shot.terminal) {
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
  console.log(`  wrote docs/img/${shot.name}.png`);
}

/* ---------- main ---------- */

const only = new Set(process.argv.slice(2));
const selected = SHOTS.filter((shot) => only.size === 0 || only.has(shot.name));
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
  }
  browser = await chromium.launch();
  for (const shot of selected) {
    const raw = shot.terminal ? null : await capturePage(browser, shot, origin);
    await compose(browser, shot, raw);
  }
} finally {
  await browser?.close();
  await server?.close();
}
