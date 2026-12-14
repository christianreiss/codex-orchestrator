/**
 * Website capture: website/index.html (German) and website/en.html at 320, 768
 * and 1440 px, light and dark, full page, from a local static server.
 *
 *   npm run shots:website -- --out /some/dir
 *
 * Output: <out>/<page>-<theme>-<width>.png and <out>/index.html (contact sheet).
 */
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../website");
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1]!;
};
const OUT = resolve(arg("out", join(tmpdir(), "website-shots")));
const WIDTHS = arg("widths", "320,768,1440").split(",").map(Number);
// language.js sends an English browser from index.html to en.html unless the address says ?lang=de.
const PAGES = [{ name: "de", file: "index.html?lang=de" }, { name: "en", file: "en.html" }];
const TYPES: Record<string, string> = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".webp": "image/webp", ".woff2": "font/woff2" };

const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://x").pathname.replace(/^\/$/, "/index.html");
  try {
    const file = resolve(SITE, `.${path}`);
    if (!file.startsWith(SITE)) throw new Error("outside");
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  } catch {
    response.writeHead(404).end("not found");
  }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
if (!address || typeof address === "string") throw new Error("no port");

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const cards: string[] = [];
try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of WIDTHS) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: "reduce", locale: "en-GB", timezoneId: "Europe/Berlin" });
      for (const site of PAGES) {
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${address.port}/${site.file}`, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(400);
        const file = `${site.name}-${theme}-${width}.png`;
        await page.screenshot({ path: join(OUT, file), fullPage: true, animations: "disabled" });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        const lang = await page.evaluate(() => document.documentElement.lang);
        if (lang !== (site.name === "de" ? "de" : "en")) throw new Error(`${site.file} came up as lang=${lang} (redirected to ${page.url()})`);
        cards.push(`<figure data-w="${width}" data-t="${theme}"><a href="${file}"><img loading="lazy" src="${file}"></a><figcaption>${site.file} · ${theme} · ${width}px${overflow > 1 ? ` · <b class="w">horizontal overflow ${overflow}px</b>` : ""}</figcaption></figure>`);
        await page.close();
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
const sheet = `<!doctype html><meta charset="utf-8"><title>Website captures</title><style>
body{font:13px system-ui;margin:16px;background:#e5e7eb}.g{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}
figure{margin:0;background:#fff;padding:8px;border-radius:6px}img{display:block;border:1px solid #cbd5e1;max-width:420px;height:auto}
figure[data-w="1440"] img{max-width:640px}.w{color:#b91c1c}</style><h1>Website, ${cards.length} captures</h1><div class="g">${cards.join("")}</div>`;
writeFileSync(join(OUT, "index.html"), sheet);
console.error(`wrote ${cards.length} captures -> ${OUT}/index.html`);
