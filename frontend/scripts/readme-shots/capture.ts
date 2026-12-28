/**
 * Regenerates the README screenshots in docs/img/.
 *
 *   npm run shots:readme                          # every shot except those on hold
 *   npm run shots:readme -- hosts active-clients  # only the named shots
 *
 * Options: --origin URL takes a console that is already served (a finished build)
 * instead of starting Vite; --out DIR writes a trial run to DIR and leaves
 * docs/img and the website alone.
 *
 * Each PNG is reduced to a 256-colour palette by compress.py (Python 3 with
 * Pillow and libimagequant; without them the lossless PNG is kept), and the
 * Agents shot also refreshes the website's example view.
 *
 * The console runs against the demo fleet in fixtures.ts, so no orchestrator,
 * database or real data is involved. Each page is captured, then composited into
 * a window frame.
 *
 * The terminal shots render the four persona ANSI fixtures: the real
 * terminalui.PrintBootScreen output for a demo ScreenInput, captured under a
 * truecolor PTY. Regenerate those when the wrapper's boot screen changes:
 *   python3 scripts/readme-shots/terminals.py
 */
import { createServer, type ViteDevServer } from "vite";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { ownerStream } from "../../e2e/owner-stream.ts";
import { RUN_ID } from "../../e2e/workflow-fixtures.ts";
import { adminFixture, boardOpFixture, DEMO_TIME } from "./fixtures.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = resolve(HERE, "../..");
const SCALE = 1.5;

/** Everything on the command line that is no option names a shot. */
const names = process.argv.slice(2);
function option(name: string): string | undefined {
  const at = names.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const [, value] = names.splice(at, 2);
  if (!value) throw new Error(`--${name} needs a value`);
  return value;
}
const ORIGIN = option("origin")?.replace(/\/$/, "");
const TRIAL = option("out");
const OUT = resolve(TRIAL ?? resolve(FRONTEND, "../docs/img"));

type Scheme = "light" | "dark";

interface Shot {
  name: string;
  title: string;
  /** Admin route under /admin. */
  path?: string;
  scheme?: Scheme;
  /** The window. A page that scrolls gets its height from `show` instead. */
  viewport?: { width: number; height: number };
  /** What a scrolling page shows: all of it, or the part from and up to a section. */
  show?: { from?: string; until?: string };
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

/**
 * Give the window the height of what it shows, so that no row is cut in half when a page
 * grows or shrinks. The navigation always fits.
 */
async function fitWindow(page: Page, show: NonNullable<Shot["show"]>) {
  const { width } = page.viewportSize()!;
  // In a low window the page and the navigation both scroll, so each tells its full height.
  await page.setViewportSize({ width, height: 400 });
  const { start, height } = await page.evaluate(({ from, until }) => {
    const main = document.querySelector("main")!;
    const nav = document.querySelector('nav[aria-label="Primary navigation"]')!;
    const top = (name: string) => {
      const heading = [...main.querySelectorAll("h2, h3")].find((item) => item.textContent!.trim() === name);
      if (!heading) throw new Error(`The page has no section "${name}"`);
      return heading.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    };
    const start = from ? top(from) - main.querySelector("header")!.offsetHeight - 20 : 0;
    const end = until ? top(until) - 16 : main.scrollHeight;
    const around = window.innerHeight - main.clientHeight;
    return { start, height: Math.max(end - start + around, window.innerHeight + nav.scrollHeight - nav.clientHeight) };
  }, show);
  // Even, so that 1.5 times the height is whole pixels.
  await page.setViewportSize({ width, height: 2 * Math.ceil(height / 2) });
  await page.locator("main").evaluate((main, start) => { main.scrollTop = start; }, start);
}

const SHOTS: Shot[] = [
  { name: "overview", title: "Overview", path: "/dashboard", scheme: "dark", show: {}, accessRequest: true },
  { name: "overview-light", title: "Overview", path: "/dashboard", show: {}, accessRequest: true },
  { name: "cdx-launch", title: "~ — cdx", terminal: "cdx" },
  { name: "clx-launch", title: "~ — clx", terminal: "clx" },
  { name: "cgx-launch", title: "~ — cgx", terminal: "cgx" },
  { name: "ckx-launch", title: "~ — ckx", terminal: "ckx" },
  { name: "hosts", title: "Hosts", path: "/hosts", show: {}, accessRequest: true },
  { name: "android-companion", title: "Android companion", android: ["overview", "decision-bar", "quotas-multi-account"] },
  { name: "host-detail", title: "Hosts · lab-01.example.net", path: "/hosts/8", show: {}, accessRequest: true },
  { name: "active-clients", title: "Agents", path: "/agents?session=33333333-3333-4333-8333-333333333333", viewport: { width: 1440, height: 1050 }, website: "website/assets/sessions.webp", prepare: async (page) => {
    await page.getByRole("region", { name: "Conversation view" }).getByRole("button", { name: "Wait for 18:00" }).waitFor();
  } },
  { name: "agent-graph", title: "Agents · Graph", path: "/agents?view=graph", viewport: { width: 1440, height: 1050 } },
  { name: "accounts", title: "Accounts · Claude", path: "/accounts?engine=claude", show: { until: "How work is shared" }, prepare: async (page) => {
    await page.getByRole("slider", { name: "Claude quota chart: time" }).waitFor();
  } },
  { name: "account-rollover", title: "Accounts · How work is shared", path: "/accounts?engine=claude", show: { from: "How work is shared" }, prepare: async (page) => {
    await page.getByRole("list", { name: "Where Claude sessions run" }).getByText("To Reviews").waitFor();
  } },
  { name: "workflow-run", title: "Workflows · Release 2.4 verification", path: `/workflows/runs/${RUN_ID}`, show: {}, prepare: async (page) => {
    await page.getByRole("heading", { name: "Release 2.4 verification" }).waitFor();
  } },
  { name: "wake-cron", title: "Wake-ups", path: "/schedules", show: {} },
  { name: "remote-sessions", title: "Agents · Start agent", path: "/agents", prepare: async (page) => {
    await page.getByRole("button", { name: "Start agent" }).click();
    const sheet = page.getByRole("dialog", { name: "Start agent" });
    await sheet.getByLabel("Instruction").fill("Go through the refunds pull request.\n\nLook at duplicate delivery, expired keys and partial refunds, and put every finding on the project board.");
    await sheet.getByRole("button", { name: /^More options/ }).click();
    await sheet.getByRole("checkbox", { name: "Plan first, then wait for my approval" }).check();
  } },
  { name: "memory-atlas", title: "Library · Memories", path: "/library?type=memories&view=map&layers=tags", viewport: { width: 1440, height: 900 }, prepare: async (page) => {
    await page.getByRole("region", { name: "Memory map" }).waitFor();
  } },
  { name: "project-board", title: "Projects · Checkout v2", path: "/projects/checkout-v2/board", viewport: { width: 2064, height: 900 } },
  { name: "git-director", title: "Git merges · Worktrees", path: "/git-director?view=worktrees", show: {} },
  { name: "git-director-merges", title: "Git merges · A merge that waits", path: "/git-director", prepare: async (page) => {
    await page.getByRole("button", { name: "test/refund-contracts → main" }).click();
    await page.getByRole("dialog", { name: "test/refund-contracts → main" }).waitFor();
  } },
  { name: "fleet-instructions", title: "Library · Agent rules", path: "/library/agent-rules", viewport: { width: 1440, height: 904 } },
  { name: "api-access", title: "Settings · API keys", path: "/api-keys", show: {} },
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
    let body = boardOpFixture(url.pathname) ?? adminFixture(url.pathname, url.searchParams, { accessRequest: shot.accessRequest ?? false });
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

/** A page's picture and the size of its window. */
interface Capture { png: Buffer; width: number; height: number }

async function capturePage(browser: Browser, shot: Shot, origin: string): Promise<Capture> {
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
  if (shot.show) {
    await fitWindow(page, shot.show);
    // Charts and pinned bars draw once more for the new height.
    await page.waitForTimeout(300);
  }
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
  const size = page.viewportSize()!;
  if (errors.length) throw new Error(`${shot.name}: page errors\n    ${errors.join("\n    ")}`);
  await context.close();
  return { png, ...size };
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

/** The Iris mark's half blocks, painted as two halves of a full cell so that the rows join as in a terminal. */
function blockHtml(text: string, ink: string, ground: string): string {
  return [...text].map((ch) => {
    const [top, bottom] = ch === "▀" ? [ink, ground] : ch === "▄" ? [ground, ink] : [ink, ink];
    return `<span class="block" style="background:linear-gradient(${top} 50%,${bottom} 50%)"></span>`;
  }).join("");
}

/** SGR subset the boot screen emits: reset, bold, and 24-bit colours. */
function ansiToHtml(ansi: string): string {
  let bold = false;
  let color: string | null = null;
  let ground: string | null = null;
  let html = "";
  const span = (text: string) => {
    if (!text) return;
    // Only the mark uses these halves; the quota bars' own blocks stay glyphs.
    if (/[▀▄]/.test(text) || (/^[█ ]+$/.test(text) && !color)) {
      for (const run of text.split(/([▀▄█]+)/)) {
        html += /^[▀▄█]/.test(run) ? blockHtml(run, color ?? "hsl(180 10% 92%)", ground ?? "transparent") : cellHtml(run);
      }
      return;
    }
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
        ground = null;
      } else if (code === 1) bold = true;
      else if (code === 38 && codes[j + 1] === 2) {
        color = `rgb(${codes[j + 2]},${codes[j + 3]},${codes[j + 4]})`;
        j += 4;
      } else if (code === 48 && codes[j + 1] === 2) {
        ground = `rgb(${codes[j + 2]},${codes[j + 3]},${codes[j + 4]})`;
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
  `@font-face{font-family:"${family}";font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(resolve(FRONTEND, "static/fonts", file)).toString("base64")}) format("woff2");}`;

const FONTS =
  fontFace("Hanken Grotesk", "hanken-grotesk-variable-latin.woff2") +
  fontFace("JetBrains Mono", "jetbrains-mono-variable-latin.woff2");

function frameHtml(shot: Shot, inner: string, width: number, height: number): string {
  const dark = shot.scheme === "dark" || Boolean(shot.terminal);
  return `<!doctype html><html><head><style>
${FONTS}
*{box-sizing:border-box;margin:0}
html,body{width:${width}px;height:${height}px}
/* The console's own canvas and ink (src/lib/styles/tokens.css): the picture shows the product, not a backdrop. */
body{font-family:"Hanken Grotesk",sans-serif;display:grid;place-items:center;overflow:hidden;background:${dark ? "hsl(190 16% 6%)" : "hsl(180 11% 90%)"}}
.window{position:relative;border-radius:14px;overflow:hidden;
  background:${dark ? "hsl(190 16% 6%)" : "hsl(180 11% 94%)"};
  box-shadow:0 0 0 1px ${dark ? "hsl(190 20% 80% / .12)" : "hsl(190 20% 20% / .10)"},0 24px 60px -24px hsl(190 40% 6% / ${dark ? ".8" : ".35"});}
.bar{height:40px;display:flex;align-items:center;gap:8px;padding:0 16px;
  background:${dark ? "hsl(188 11% 12%)" : "hsl(180 11% 97%)"};border-bottom:1px solid ${dark ? "hsl(190 20% 80% / .10)" : "hsl(190 20% 20% / .10)"}}
.dot{width:12px;height:12px;border-radius:50%;background:${dark ? "hsl(188 8% 30%)" : "hsl(180 8% 80%)"}}
.title{flex:1;text-align:center;margin-right:52px;font-size:13px;font-weight:500;color:${dark ? "hsl(185 8% 68%)" : "hsl(190 10% 36%)"}}
.window img{display:block}
.phones{position:relative;display:flex;gap:56px}
.phone{display:block;border-radius:36px;border:10px solid hsl(190 16% 6%);box-shadow:0 0 0 1px hsl(190 20% 20% / .2),0 24px 60px -24px hsl(190 40% 6% / .5)}
.terminal{padding:28px 34px 34px;background:hsl(188 11% 10%)}
pre{font-family:"JetBrains Mono",monospace;font-size:16px;line-height:1.5;color:hsl(180 10% 92%);font-variant-ligatures:none}
.cell{display:inline-block;width:1ch;text-align:center;overflow:visible;white-space:pre}
.tall{transform:scaleY(1.25)}
.block{display:inline-block;width:1ch;height:1.5em;vertical-align:top}
.prompt{color:#34d399;font-weight:700}.path{color:#60a5fa}.dollar{color:#8b90a5}.dim{color:#8b90a5}
</style></head><body>
${shot.android ? inner : `<div class="window">
<div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="title">${escapeHtml(shot.title)}</span></div>
${inner}
</div>`}</body></html>`;
}

/** Phone frames side by side, without a window bar. */
function androidHtml(frames: string[]): string {
  const dir = process.env.ANDROID_FRAMES!;
  return `<div class="phones">${frames.map((name) =>
    `<img class="phone" src="data:image/png;base64,${readFileSync(resolve(dir, `companion-${name}.png`)).toString("base64")}" width="405" height="900">`).join("")}</div>`;
}

async function compose(browser: Browser, shot: Shot, raw: Capture | null): Promise<void> {
  let width = 1600;
  let height = 1040;
  let inner: string;
  if (shot.android) {
    width = 140 + shot.android.length * 480;
    inner = androidHtml(shot.android);
  } else if (shot.terminal) {
    // One canvas for all four cards, a little larger than the tallest: they stand in pairs at half the page's width.
    width = 1060;
    height = 1020; // the Iris mark adds nine rows
    inner = terminalHtml(shot.terminal);
  } else {
    width = raw!.width + 160;
    height = raw!.height + 140;
    inner = `<img src="data:image/png;base64,${raw!.png.toString("base64")}" width="${raw!.width}" height="${raw!.height}">`;
  }
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SCALE });
  const page = await context.newPage();
  await page.setContent(frameHtml(shot, inner, width, height));
  await page.evaluate(() => document.fonts.ready);
  const file = resolve(OUT, `${shot.name}.png`);
  writeFileSync(file, await page.screenshot());
  await context.close();
  const website = shot.website ? (TRIAL ? resolve(OUT, basename(shot.website)) : resolve(FRONTEND, "..", shot.website)) : null;
  const shrink = spawnSync("python3", ["-I", resolve(HERE, "compress.py"), file, ...(website ? ["--webp", website] : [])], { stdio: "inherit" });
  if (shrink.status !== 0) console.warn(`  ${shot.name}: compress.py exited ${shrink.status}; kept the lossless PNG`);
  console.log(`  wrote ${file}${website ? ` and ${website}` : ""}`);
}

/* ---------- main ---------- */

const only = new Set(names);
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
    if (ORIGIN) {
      // The console is served already; Vite only loads the e2e fixtures.
      origin = ORIGIN;
      server = await createServer({ root: FRONTEND, configFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
    } else {
      server = await createServer({ root: FRONTEND, logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("Local console has no TCP port");
      origin = `http://127.0.0.1:${address.port}`;
    }
    e2eFixture = ((await server.ssrLoadModule("/e2e/admin-fixtures.ts")) as { fixture: typeof e2eFixture }).fixture;
  }
  browser = await chromium.launch();
  mkdirSync(OUT, { recursive: true });
  // One broken page does not hide the others: finish the run, then name every failure.
  const failed: string[] = [];
  for (const shot of selected) {
    try {
      const raw = shot.terminal || shot.android ? null : await capturePage(browser, shot, origin);
      await compose(browser, shot, raw);
    } catch (error) {
      failed.push(`${shot.name}: ${(error as Error).message}`);
      console.error(`  FAILED ${shot.name}`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} of ${selected.length} screenshots failed\n${failed.join("\n")}`);
} finally {
  await browser?.close();
  await server?.close();
}
