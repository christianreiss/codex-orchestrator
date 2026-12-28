/** The highlighter and the math renderer, each fetched the first time an answer needs it. */
import type { Enhancers } from "./markdown.ts";

export const enhancers = $state<{ value: Enhancers }>({ value: {} });
const started = new Set<string>();

export function loadEnhancers(highlight: boolean, math: boolean): void {
  // A chunk that did not arrive leaves the plain text; the next answer asks again.
  if (highlight && !started.has("highlight")) {
    started.add("highlight");
    import("./highlight.ts").then((m) => { enhancers.value = { ...enhancers.value, highlight: m.highlight }; }, () => started.delete("highlight"));
  }
  if (math && !started.has("math")) {
    started.add("math");
    import("./math.ts").then((m) => { enhancers.value = { ...enhancers.value, math: m.math }; }, () => started.delete("math"));
  }
}
