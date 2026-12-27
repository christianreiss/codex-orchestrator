import { copyTextToClipboard } from "#lib/utils/copy-text.ts";

/* ── motion ──────────────────────────────────────────────────────────────── */

const reduceMotion =
  typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

export function prefersReducedMotion(): boolean {
  return reduceMotion?.matches ?? false;
}

/* ── time ────────────────────────────────────────────────────────────────── */

export function clockTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
}

/** "4m", "2h" — used for "still waiting 4m" and the last-heartbeat line. */
export function shortAge(from: string, now: number): string {
  const started = Date.parse(from);
  if (!Number.isFinite(started)) return "";
  const seconds = Math.max(0, Math.round((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/* ── code copy ───────────────────────────────────────────────────────────── */

/**
 * Appends a copy button to each rendered code block. `md-prose.css` draws it:
 * the CSP blocks style attributes.
 */
export function attachCopyButtons(root: HTMLElement): void {
  for (const pre of root.querySelectorAll<HTMLPreElement>("pre:not([data-copy])")) {
    pre.dataset.copy = "1";
    const text = pre.querySelector("code")?.textContent ?? pre.textContent ?? "";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "md-copy";
    const say = (word: string, name: string) => { button.textContent = word; button.setAttribute("aria-label", name); };
    say("Copy", "Copy code");
    button.addEventListener("click", async () => {
      button.disabled = true;
      if (await copyTextToClipboard(text)) say("Copied", "Code copied");
      else say("Copy failed", "Copy failed. Select the code and copy it by hand.");
      button.disabled = false;
      setTimeout(() => say("Copy", "Copy code"), 1600);
    });
    pre.appendChild(button);
  }
}

/* ── notifications ───────────────────────────────────────────────────────── */
