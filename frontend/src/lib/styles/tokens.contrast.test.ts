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
const light = block(":root, .light {");
const darkBlock = block(".dark {");
const dark = { ...light, ...darkBlock };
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
type Vec = readonly [number, number, number];
type Lab = readonly [number, number, number];
/** An "H S% L%" token as the browser paints it: 8-bit sRGB, as a `#rrggbb` hex. */
function tokenHex(token: string): string {
  return `#${rgb(token).map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
}
/** `#rrggbb` -> sRGB floats in [0, 1]. */
function hexRgb(hex: string): Vec {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex); assert.ok(match, `invalid hex ${hex}`);
  return [match[1], match[2], match[3]].map((part) => parseInt(part!, 16) / 255) as unknown as Vec;
}
// One arithmetic for the console, Android and terminal palette tests (plan: palette.md, section 6.5):
// the 7-decimal sRGB -> XYZ matrix, the 0.04045 knee, D65 0.95047 / 1 / 1.08883 and the CIE Lab knee.
const toLinear = (v: number) => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
function linearLab([r, g, b]: Vec): Lab {
  const x = (.4124564 * r + .3575761 * g + .1804375 * b) / .95047;
  const y = .2126729 * r + .7151522 * g + .0721750 * b;
  const z = (.0193339 * r + .1191920 * g + .9503041 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
const hexLab = (hex: string): Lab => linearLab(hexRgb(hex).map(toLinear) as unknown as Vec);
/** CIEDE2000 between two CIE Lab colours. */
function ciede2000([l1, a1, b1]: Lab, [l2, a2, b2]: Lab): number {
  const rad = Math.PI / 180;
  const cBar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = .5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + 25 ** 7)));
  const a1p = (1 + g) * a1; const a2p = (1 + g) * a2;
  const c1 = Math.hypot(a1p, b1); const c2 = Math.hypot(a2p, b2);
  const h1 = c1 === 0 ? 0 : (Math.atan2(b1, a1p) / rad + 360) % 360; const h2 = c2 === 0 ? 0 : (Math.atan2(b2, a2p) / rad + 360) % 360;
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
/** CIEDE2000 between two "H S% L%" tokens as painted (8-bit sRGB, D65). */
const deltaE = (a: string, b: string): number => ciede2000(hexLab(tokenHex(a)), hexLab(tokenHex(b)));
/** Machado, Oliveira and Fernandes 2009 at severity 1.0, applied to linear RGB and clamped to [0, 1]. */
const CVD = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
} as const;
type Deficiency = keyof typeof CVD;
function simulatedLab(hex: string, kind: Deficiency): Lab {
  const linear = hexRgb(hex).map(toLinear);
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return linearLab(CVD[kind].map((row) => clamp(row[0] * linear[0]! + row[1] * linear[1]! + row[2] * linear[2]!)) as unknown as Vec);
}
/** The smallest CIEDE2000 over the three simulated deficiencies, with the one that gave it. */
function cvdDeltaE(a: string, b: string): { value: number; kind: Deficiency } {
  return (Object.keys(CVD) as Deficiency[]).map((kind) => ({ kind, value: ciede2000(simulatedLab(a, kind), simulatedLab(b, kind)) }))
    .reduce((low, next) => (next.value < low.value ? next : low));
}
/**
 * Grok's margins on the console, worst case per theme: contrast over background, card, popover,
 * secondary and muted (gate 3); normal-vision CIEDE2000 against status, quiet ink, body text and the
 * other personas (gate 15); the worst simulated deficiency against warning and danger (gate 8) and
 * against the other personas (gate 6).
 */
const GROK_MARGINS = { light: { contrast: 4, normal: 19.9, cvdStatus: 14.2, cvdPersonas: 14.8 }, dark: { contrast: 4.6, normal: 20.3, cvdStatus: 10.9, cvdPersonas: 18.8 } };
describe("colour arithmetic shared with the Android and terminal palette tests", () => {
  it("matches Sharma, Wu and Dalal's CIEDE2000 test pairs 1, 2, 7 and 11", () => {
    const pairs: Array<[Lab, Lab, number]> = [
      [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
      [[50, 3.1571, -77.2803], [50, 0, -82.7485], 2.8615],
      [[50, 0, 0], [50, -1, 2], 2.3669],
      [[50, 2.49, -0.001], [50, -2.49, 0.0011], 7.2195],
    ];
    for (const [a, b, expected] of pairs) assert.ok(Math.abs(ciede2000(a, b) - expected) < 1e-4, `ΔE ${ciede2000(a, b)} != ${expected}`);
  });
  it("wires the colour-vision simulation: #C4C84A vs #FABD42 under protanopia is 0.82 ± 0.05", () => {
    const d = ciede2000(simulatedLab("#c4c84a", "protan"), simulatedLab("#fabd42", "protan"));
    assert.ok(Math.abs(d - .82) <= .05, `protan ΔE ${d.toFixed(3)}`);
  });
});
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
      for (const surface of ["background", "card", "popover"]) {
        for (const fill of ["primary", "destructive"]) {
          assert.ok(contrast(tokens[`${fill}-foreground`]!, tokens[fill]!, .9, tokens[surface]!) >= 4.5, `${name}: ${fill} button under the pointer on ${surface}`);
        }
      }
      assert.ok(contrast(tokens["attention-foreground"]!, tokens.attention!) >= 7, `${name}: the count that needs you`);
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
  // cannot say "looks alike", so the distance is CIEDE2000 in the same theme. One constraint set for
  // the console, Android and terminal palette tests (palette decision, 2026-12-14).
  const quietInks = (mode: string, tokens: Tokens) => {
    const quiet = [["muted-foreground", tokens["muted-foreground"]!]] as Array<[string, string]>;
    // The increased-contrast quiet ink is a quiet ink too (and TopologyGraph's unknown-engine colour).
    const more = block(mode === "light" ? ":root, .light {" : ".dark {", css.indexOf("@media (prefers-contrast: more)"));
    if (more["muted-foreground"]) quiet.push(["muted-foreground (more contrast)", more["muted-foreground"]]);
    return quiet;
  };
  it("keeps every persona visible on every surface it is drawn on", () => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const persona of PERSONAS) {
        for (const surface of ["background", "card", "popover", "secondary", "muted"]) {
          const ratio = contrast(tokens[`persona-${persona}`]!, tokens[surface]!);
          assert.ok(ratio >= 3, `${mode} ${persona} on ${surface}: ${ratio.toFixed(2)} < 3`);
        }
      }
    }
  });
  it("keeps every persona apart from status colours, quiet ink, body text and each other (CIEDE2000 >= 15)", () => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const persona of PERSONAS) {
        const value = tokens[`persona-${persona}`]!;
        const against: Array<[string, string]> = [
          ...["success", "warning", "destructive", "primary", "info"].map((status) => [status, tokens[status]!] as [string, string]),
          ...quietInks(mode, tokens),
          ["foreground", tokens.foreground!],
          ...PERSONAS.filter((other) => other !== persona).map((other) => [`persona ${other}`, tokens[`persona-${other}`]!] as [string, string]),
        ];
        for (const [name, other] of against) {
          const d = deltaE(value, other);
          assert.ok(d >= 15, `${mode} ${persona} vs ${name}: ΔE ${d.toFixed(1)} < 15`);
        }
      }
    }
  });
  it("keeps every persona apart from warning and danger (>= 8), from success, primary and quiet ink (>= 6) and from each other (>= 6) under colour-vision deficiency", (t) => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const persona of PERSONAS) {
        const value = tokenHex(tokens[`persona-${persona}`]!);
        for (const status of ["warning", "destructive"]) {
          const { value: d, kind } = cvdDeltaE(value, tokenHex(tokens[status]!));
          assert.ok(d >= 8, `${mode} ${persona} vs ${status} (${kind}): ΔE ${d.toFixed(1)} < 8`);
        }
        for (const other of PERSONAS.filter((o) => o > persona)) {
          const { value: d, kind } = cvdDeltaE(value, tokenHex(tokens[`persona-${other}`]!));
          assert.ok(d >= 6, `${mode} ${persona} vs ${other} (${kind}): ΔE ${d.toFixed(1)} < 6`);
        }
        // Success, the primary (link and "Working") blue and the quiet inks: a persona beside a link or a
        // muted word must not collapse onto it (review 2, P1-11: Claude dark vs primary was 1.1, deutan).
        for (const [name, other] of [["success", tokens.success!], ["primary", tokens.primary!], ...quietInks(mode, tokens)] as Array<[string, string]>) {
          const { value: d, kind } = cvdDeltaE(value, tokenHex(other));
          t.diagnostic(`${mode} ${persona} vs ${name}: CVD ΔE ${d.toFixed(1)} (${kind})`);
          assert.ok(d >= 6, `${mode} ${persona} vs ${name} (${kind}): ΔE ${d.toFixed(1)} < 6`);
        }
      }
    }
  });
  it("records the margins of the chosen Grok pair (#78775E light, #9B9931 dark)", () => {
    // Computed 2026-12-27 for the console's new palette with this file's arithmetic (light re-picked for the success floor, review 2
    // P1-11); a later token change that eats a margin fails here.
    const grok = { light: light["persona-grok"]!, dark: dark["persona-grok"]! };
    const margins = Object.fromEntries(Object.entries(grok).map(([mode, value]) => {
      const tokens = mode === "light" ? light : dark;
      return [mode, {
        contrast: Math.min(...["background", "card", "popover", "secondary", "muted"].map((surface) => contrast(value, tokens[surface]!))),
        normal: Math.min(...[...["success", "warning", "destructive", "primary", "info", "foreground"].map((n) => tokens[n]!), ...quietInks(mode, tokens).map(([, ink]) => ink),
          ...PERSONAS.filter((p) => p !== "grok").map((p) => tokens[`persona-${p}`]!)].map((other) => deltaE(value, other))),
        cvdStatus: Math.min(...["warning", "destructive"].map((n) => cvdDeltaE(tokenHex(value), tokenHex(tokens[n]!)).value)),
        cvdPersonas: Math.min(...PERSONAS.filter((p) => p !== "grok").map((p) => cvdDeltaE(tokenHex(value), tokenHex(tokens[`persona-${p}`]!)).value)),
      }];
    }));
    assert.deepEqual(Object.fromEntries(Object.entries(margins).map(([mode, m]) => [mode, Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Math.round(v * 10) / 10]))])), GROK_MARGINS);
  });
  it("renders exactly the shared engine palette in docs/contracts/status-terms.json", () => {
    const contract = JSON.parse(readFileSync(resolve(ROOT, "docs/contracts/status-terms.json"), "utf8")) as { personas: Record<string, { light: string; dark: string }> };
    for (const persona of PERSONAS) {
      for (const [mode, tokens] of Object.entries({ light, dark })) {
        const hex = contract.personas[persona]?.[mode as "light" | "dark"];
        assert.ok(hex, `contract misses ${persona} ${mode}`);
        // The rendered 8-bit hex, not the token text: two integer tokens can paint the same hex.
        assert.equal(tokenHex(tokens[`persona-${persona}`]!), hex.toLowerCase(), `${mode} ${persona}: token paints something other than the contract's ${hex}`);
      }
    }
  });
  // The pace chart's hues are flat hexes shared by both themes; each line must clear
  // the 3:1 graphical-object floor on every surface.
  it("keeps every chart hue visible on light and dark surfaces", () => {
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
  it("keeps the navigation readable on the canvas it lies on", () => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const label of ["muted-foreground", "foreground"]) {
        assert.ok(contrast(tokens[label]!, tokens.canvas!) >= 4.5, `${mode}: ${label} on the canvas`);
        assert.ok(contrast(tokens[label]!, tokens.secondary!) >= 4.5, `${mode}: ${label} on a row under the pointer`);
      }
      assert.ok(contrast(tokens["accent-foreground"]!, tokens.accent!) >= 4.5, `${mode}: the selected entry`);
      assert.ok(contrast(tokens.primary!, tokens.card!) >= 4.5, `${mode}: the current page's icon`);
      assert.ok(contrast(tokens.live!, tokens.card!) >= 3, `${mode}: the working dot`);
    }
  });
  // A dot is all that marks a row for somebody who scans the list: it needs the floor of a graphical object on
  // every surface a row can lie on, also under the pointer and while it is chosen.
  it("keeps the dots of a list visible on every surface", () => {
    for (const [mode, tokens] of Object.entries({ light, dark })) {
      for (const mark of ["attention-mark", "input", "live", "destructive"]) {
        for (const surface of ["background", "canvas", "card", "popover", "secondary", "muted", "accent"]) {
          assert.ok(contrast(tokens[mark]!, tokens[surface]!) >= 3, `${mode}: ${mark} on ${surface} is ${contrast(tokens[mark]!, tokens[surface]!).toFixed(2)}`);
        }
      }
    }
  });
});
