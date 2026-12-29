#!/usr/bin/env node
// Writes ui/components/Lucide.kt: the app draws the same icon family as the web console (Lucide, ISC).
//
//   node mobile/android/tools/icons/lucide.mjs        (after `npm ci` in frontend/)
//
// To add an icon, add a line to ICONS, run this, and give it its meaning in AppIcons.kt.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const lucide = join(root, "frontend/node_modules/@lucide/svelte");
const target = join(root, "mobile/android/app/src/main/java/io/uggs/orchestrator/ui/components/Lucide.kt");

const ICONS = [
  "archive", "archive-restore", "arrow-down", "arrow-up", "audio-lines", "bell", "bell-off", "brain", "calendar-clock", "camera", "check",
  "check-check", "chevron-down", "chevron-left", "chevron-right", "chevron-up", "chevrons-up-down", "circle-alert", "circle-arrow-up",
  "circle-check", "circle-stop", "circle-x", "clock", "cloud-off", "code-xml", "copy", "download", "ear", "ellipsis", "external-link", "file",
  "file-archive", "file-spreadsheet", "file-text", "files", "folder", "folder-input", "globe", "hash", "house", "image", "images", "info",
  "keyboard", "link-2", "list-filter", "lock", "lock-open", "maximize-2", "megaphone", "message-circle-dashed", "messages-square", "mic", "mic-off",
  "moon", "panel-left", "pencil", "phone", "phone-off", "pin", "pin-off", "play", "plus", "radio-tower", "refresh-cw", "reply", "rotate-cw", "save",
  "scan-qr-code", "search", "send", "server", "server-cog", "settings", "share-2", "sparkles", "square", "square-pen", "square-terminal", "table-2",
  "telescope", "trash-2", "undo-2", "user-round", "user-round-cog", "users", "volume-2", "x",
];
/** Mirrored in right-to-left layouts: they point along the reading direction. */
const MIRRORED = new Set(["chevron-left", "chevron-right", "external-link", "reply", "undo-2"]);

const n = (value) => Number(value ?? 0);
/** Every SVG shape as path data: Compose draws paths only. */
function pathOf([tag, a]) {
  switch (tag) {
    case "path": return a.d;
    case "line": return `M${n(a.x1)} ${n(a.y1)}L${n(a.x2)} ${n(a.y2)}`;
    case "circle": return ellipse(n(a.cx), n(a.cy), n(a.r), n(a.r));
    case "ellipse": return ellipse(n(a.cx), n(a.cy), n(a.rx), n(a.ry));
    case "polyline": return `M${a.points.trim()}`;
    case "polygon": return `M${a.points.trim()}z`;
    case "rect": {
      const [x, y, w, h] = [n(a.x), n(a.y), n(a.width), n(a.height)];
      const r = Math.min(n(a.rx ?? a.ry), w / 2, h / 2);
      return r === 0 ? `M${x} ${y}h${w}v${h}h${-w}z`
        : `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;
    }
    default: throw new Error(`unknown shape ${tag}`);
  }
}
const ellipse = (cx, cy, rx, ry) => `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0`;
const kotlinName = (name) => name.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join("");

const version = JSON.parse(readFileSync(join(lucide, "package.json"), "utf8")).version;
const lines = ICONS.map((name) => {
  // A renamed icon keeps its old name as a module that points to the new file.
  const file = readFileSync(join(lucide, "dist/icons", `${name}.js`), "utf8").match(/from "\.\/(.+?\.svelte)"/)[1];
  const source = readFileSync(join(lucide, "dist/icons", file), "utf8");
  const { node } = JSON.parse(source.match(/__iconData = (\{.*?\});\n/s)[1]);
  const paths = node.map((shape) => JSON.stringify(pathOf(shape))).join(", ");
  return `    val ${kotlinName(name)} = lucide("${kotlinName(name)}", ${paths}${MIRRORED.has(name) ? ", mirrored = true" : ""})`;
});

writeFileSync(target, `package io.uggs.orchestrator.ui.components

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/*
 * Written by tools/icons/lucide.mjs, do not edit. Lucide ${version}, ISC (assets/licenses/lucide-ISC.txt): the icon family of the
 * web console, 2 px round strokes on a 24 px grid. Screens use AppIcons, which gives each drawing its one meaning.
 */
internal fun lucide(name: String, vararg paths: String, mirrored: Boolean = false): ImageVector =
    ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f, autoMirror = mirrored).apply {
        paths.forEach { path ->
            addPath(addPathNodes(path), stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
        }
    }.build()

internal object Lucide {
${lines.join("\n")}
}
`);
console.log(`${ICONS.length} icons from Lucide ${version}`);
