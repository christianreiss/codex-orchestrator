import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
// Include surface-specific overrides from app.css alongside the shared palette.
const tokensCss = readFileSync(resolve(ROOT, "frontend/src/lib/styles/tokens.css"), "utf8");
const css = `${tokensCss}\n${readFileSync(resolve(ROOT, "frontend/src/app.css"), "utf8")}`;
type Tokens = Record<string, string>;
function block(anchor: string, from = 0): Tokens {
  assert.ok(from !== -1, `missing the block before ${anchor}`);
  const start = css.indexOf(anchor, from); assert.ok(start !== -1, `missing ${anchor}`);
  const open = css.indexOf("{", start); const close = css.indexOf("}", open);
  return Object.fromEntries([...css.slice(open + 1, close).matchAll(/--([\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));
}
const light = block(":root {");
const darkBlock = block(".dark {");
const dark = { ...light, ...darkBlock };
const sidebar = { ...dark, ...block(".sidebar-surface {") };
function rgb(value: string): [number, number, number] {
  const match = /^(\d+)\s+(\d+)%\s+(\d+)%$/.exec(value); assert.ok(match, `invalid HSL token ${value}`);
  const [h, s, l] = [Number(match[1]), Number(match[2]) / 100, Number(match[3]) / 100];
  const a = s * Math.min(l, 1 - l); const f = (n: number) => l - a * Math.max(-1, Math.min((n + h / 30) % 12 - 3, Math.min(9 - ((n + h / 30) % 12), 1)));
  return [f(0), f(8), f(4)];
}
/** `#rrggbb` -> the "H S% L%" token form, so graph hexes go through the same contrast math. */
function hexToken(hex: string): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex); assert.ok(match, `invalid hex ${hex}`);
  const [r, g, b] = [match[1], match[2], match[3]].map((part) => parseInt(part!, 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b); const min = Math.min(r, g, b); const l = (max + min) / 2; const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const h = d === 0 ? 0 : max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return `${Math.round((h + 360) % 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}
function contrast(a: string, b: string, opacity = 1, backdrop = b) {
  const luminance = ([r, g, b]: [number, number, number]) => {
    const linear = (v: number) => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
  };
  const base = rgb(backdrop);
  const background = rgb(b).map((value, i) => opacity * value + (1 - opacity) * base[i]!) as [number, number, number];
  const [x, y] = [luminance(rgb(a)), luminance(background)]; return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
const PERSONAS = ["codex", "claude", "grok", "kimi"] as const;
/** CIEDE2000 between two "H S% L%" tokens (sRGB, D65). */
function deltaE(a: string, b: string): number {
  const lab = (token: string) => {
    const linear = (v: number) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    const [r, g, bl] = rgb(token).map(linear) as [number, number, number];
    const x = (r * .4124 + g * .3576 + bl * .1805) / .95047;
    const y = r * .2126 + g * .7152 + bl * .0722;
    const z = (r * .0193 + g * .1192 + bl * .9505) / 1.08883;
    const f = (t: number) => t > .008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))] as const;
  };
  const rad = Math.PI / 180;
  const [l1, a1, b1] = lab(a); const [l2, a2, b2] = lab(b);
  const cBar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = .5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + 25 ** 7)));
  const a1p = (1 + g) * a1; const a2p = (1 + g) * a2;
  const c1 = Math.hypot(a1p, b1); const c2 = Math.hypot(a2p, b2);
  const h1 = (Math.atan2(b1, a1p) / rad + 360) % 360; const h2 = (Math.atan2(b2, a2p) / rad + 360) % 360;
  let dh = h2 - h1;
  if (c1 * c2 === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
  const dH = 2 * Math.sqrt(c1 * c2) * Math.sin(dh * rad / 2);
  const lBar = (l1 + l2) / 2; const cBarP = (c1 + c2) / 2;
  const hBar = c1 * c2 === 0 ? h1 + h2 : Math.abs(h1 - h2) <= 180 ? (h1 + h2) / 2 : h1 + h2 < 360 ? (h1 + h2 + 360) / 2 : (h1 + h2 - 360) / 2;
  const t = 1 - .17 * Math.cos((hBar - 30) * rad) + .24 * Math.cos(2 * hBar * rad) + .32 * Math.cos((3 * hBar + 6) * rad) - .2 * Math.cos((4 * hBar - 63) * rad);
  const rc = 2 * Math.sqrt(cBarP ** 7 / (cBarP ** 7 + 25 ** 7));
  const sl = 1 + .015 * (lBar - 50) ** 2 / Math.sqrt(20 + (lBar - 50) ** 2);
  const sc = 1 + .045 * cBarP; const sh = 1 + .015 * cBarP * t;
  const rt = -Math.sin(2 * 30 * Math.exp(-(((hBar - 275) / 25) ** 2)) * rad) * rc;
  const [dl, dc, dhh] = [(l2 - l1) / sl, (c2 - c1) / sc, dH / sh];
  return Math.sqrt(dl ** 2 + dc ** 2 + dhh ** 2 + rt * dc * dhh);
}
describe("neutral theme contrast", () => {
  for (const [name, tokens] of Object.entries({ light, dark })) {
    it(`${name} retains readable text and visible controls`, () => {
      for (const [fg, bg, min] of [["foreground", "background", 7], ["muted-foreground", "card", 4.5], ["primary-foreground", "primary", 4.5], ["destructive-foreground", "destructive", 4.5], ["input", "background", 3], ["ring", "background", 3]] as const) {
        assert.ok(contrast(tokens[fg]!, tokens[bg]!) >= min, `${name}: ${fg} on ${bg}`);
      }
      for (const surface of ["background", "card"]) {
        assert.ok(contrast(tokens.destructive!, tokens[surface]!) >= 4.5, `${name}: destructive text on ${surface}`);
      }
      // Rich-colour toast titles use the same semantic surface/text pairs.
      for (const status of ["success", "info", "warning", "destructive"]) {
        assert.ok(contrast(tokens[`${status}-muted-foreground`]!, tokens[`${status}-muted`]!) >= 4.5,
          `${name}: ${status} toast text on its muted surface`);
      }
      for (const surface of ["background", "card", "popover", "sidebar-bg"]) {
        for (const opacity of [.8, .9]) {
          assert.ok(contrast(tokens["destructive-foreground"]!, tokens.destructive!, opacity, tokens[surface]!) >= 4.5,
            `${name}: destructive hover at ${opacity} on ${surface}`);
        }
      }
    });
  }
  it("does not ship branded palette selectors or decorative serif faces", () => {
    assert.doesNotMatch(css, /pink|Source Serif|data-theme/);
  });
  it("keeps the avatar text legible on every persona colour in both themes", () => {
    assert.equal(light["persona-foreground"], "0 0% 100%", "light avatars write white on the persona");
    assert.ok(darkBlock["persona-foreground"], "dark personas are lighter, so dark declares its own avatar text");
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const persona of PERSONAS) {
        const value = tokens[`persona-${persona}`];
        assert.ok(value, `missing --persona-${persona} (${mode})`);
        assert.ok(contrast(value, tokens["persona-foreground"]!) >= 4.5, `${mode} ${persona}: avatar text needs 4.5:1`);
      }
    }
  });
  // Criterion 4 of the design review: an engine colour must not read as a status. Luminance contrast
  // cannot say "looks alike", so the distance is CIEDE2000 in the same theme.
  it("keeps every persona visible and apart from status colours, quiet ink and each other", () => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      const quiet = [["muted-foreground", tokens["muted-foreground"]!]] as Array<[string, string]>;
      // The increased-contrast quiet ink is a quiet ink too.
      const more = block(mode === "light" ? ":root {" : ".dark {", css.indexOf("@media (prefers-contrast: more)"));
      if (more["muted-foreground"]) quiet.push(["muted-foreground (more contrast)", more["muted-foreground"]]);
      for (const persona of PERSONAS) {
        const value = tokens[`persona-${persona}`]!;
        for (const surface of ["background", "card"]) {
          assert.ok(contrast(value, tokens[surface]!) >= 3, `${mode} ${persona} on ${surface}: needs 3:1`);
        }
        for (const status of ["success", "warning", "destructive", "primary"]) {
          assert.ok(deltaE(value, tokens[status]!) >= 15, `${mode} ${persona} vs ${status}: ΔE ${deltaE(value, tokens[status]!).toFixed(1)} < 15`);
        }
        for (const [name, ink] of quiet) {
          assert.ok(deltaE(value, ink) >= 15, `${mode} ${persona} vs ${name}: ΔE ${deltaE(value, ink).toFixed(1)} < 15`);
        }
        for (const other of PERSONAS.filter((o) => o > persona)) {
          const d = deltaE(value, tokens[`persona-${other}`]!);
          assert.ok(d >= 15, `${mode} ${persona} vs ${other}: ΔE ${d.toFixed(1)} < 15`);
        }
      }
    }
  });
  it("matches the shared engine palette in docs/contracts/status-terms.json", () => {
    const contract = JSON.parse(readFileSync(resolve(ROOT, "docs/contracts/status-terms.json"), "utf8")) as { personas: Record<string, { light: string; dark: string }> };
    for (const persona of PERSONAS) {
      for (const [mode, tokens] of Object.entries({ light, dark })) {
        const hex = contract.personas[persona]?.[mode as "light" | "dark"];
        assert.ok(hex, `contract misses ${persona} ${mode}`);
        // Other clients may differ by at most ΔE 5; the console holds itself to rounding.
        assert.ok(deltaE(hexToken(hex), tokens[`persona-${persona}`]!) <= 1, `${mode} ${persona}: token drifts from the contract's ${hex}`);
      }
    }
  });
  // Memory Atlas category hues are flat hexes shared by both themes; each edge,
  // border and minimap mark must clear the 3:1 graphical-object floor everywhere.
  it("keeps every graph palette hue visible on light and dark surfaces", () => {
    const palette = readFileSync(resolve(ROOT, "frontend/src/lib/constants/graph-palette.ts"), "utf8");
    const hexes = [...palette.matchAll(/^(?:export )?const (\w+) = "(#[0-9a-f]{6})"/gim)].map((match) => [match[1]!, match[2]!] as const);
    assert.ok(hexes.length >= 6, "graph palette hues not found");
    for (const [name, hex] of hexes) {
      for (const [mode, tokens] of Object.entries({ light, dark })) {
        for (const surface of ["background", "card"]) {
          assert.ok(contrast(hexToken(hex), tokens[surface]!) >= 3, `${name} ${hex} on ${mode} ${surface}`);
        }
      }
    }
  });
  it("keeps navigation labels readable on its dark rail in every mode", () => {
    assert.ok(contrast(sidebar["muted-foreground"]!, sidebar["sidebar-bg"]!) >= 4.5, "sidebar muted label contrast");
    assert.ok(contrast(sidebar["sidebar-fg"]!, sidebar.card!) >= 4.5, "sidebar account contrast");
    // The rail stays dark on a light page: its own tokens must not inherit the
    // light theme's pale status surfaces.
    const railBlock = block(".sidebar-surface {");
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      const rail = { ...tokens, ...railBlock };
      const bg = rail["sidebar-bg"]!;
      for (const label of ["muted-foreground", "foreground"]) {
        assert.ok(contrast(rail[label]!, bg) >= 4.5, `${mode} rail: ${label}`);
        assert.ok(contrast(rail[label]!, rail.muted!) >= 4.5, `${mode} rail: ${label} on a hovered row`);
      }
      assert.ok(contrast(rail.primary!, rail.primary!, .15, bg) >= 4.5, `${mode} rail: current page on its tint`);
      for (const status of ["info", "warning", "destructive"]) {
        assert.ok(contrast(rail[`${status}-muted-foreground`]!, rail[`${status}-muted`]!) >= 4.5, `${mode} rail: ${status} row text`);
        assert.ok(contrast(rail[`${status}-foreground`]!, rail[status]!) >= 4.5, `${mode} rail: ${status} count badge`);
      }
    }
  });
});
