<script lang="ts">
  /**
   * A Markdown document as it reads: a skill, a memory, the agent rules. Plain text on the page's own
   * ground; the caller gives it a frame or a height (`scrollable`) if it needs one.
   */
  import { marked } from "marked";
  import DOMPurify from "dompurify";
  import { prefersReducedMotion } from "svelte/motion";
  import { demoteHeadings } from "#lib/demote-headings.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { assignProvenance, type ProvenanceEntry } from "#lib/authoring/provenance.ts";
  import { focusWhatScrolls } from "./focusWhatScrolls";

  type Props = {
    source: string;
    class?: string;
    ariaLabel?: string;
    /** It scrolls inside a height of its own, so the keyboard must be able to reach it. */
    scrollable?: boolean;
    /** The 16 px of the manual for a text that is the page itself; otherwise 14 px. */
    reading?: boolean;
    /** Which control wrote which part, in document order: blocks are tagged so both sides can light up. */
    provenance?: ProvenanceEntry[];
    /** Keys whose blocks should read as highlighted. */
    activeKeys?: string[];
    /** Fires with the key of the block under the pointer, or null on leave. */
    onBlockHover?: (key: string | null) => void;
  };
  let {
    source,
    class: className,
    ariaLabel = "Rendered Markdown preview",
    scrollable = false,
    reading = false,
    provenance,
    activeKeys = [],
    onBlockHover,
  }: Props = $props();

  // Strip a leading YAML frontmatter block before rendering — otherwise
  // `---` read as Markdown (not YAML) is Setext heading syntax and the
  // frontmatter renders as a giant, garbled <h2>.
  const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

  const body = $derived(source.replace(FRONTMATTER_RE, "").trim());

  const html = $derived.by(() => {
    const raw = marked.parse(body, { async: false, gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(demoteHeadings(raw, "h2", { "data-source-heading": "1" }), { USE_PROFILES: { html: true } });
  });

  let container = $state<HTMLDivElement | null>(null);
  $effect(() => { if (html && container) return focusWhatScrolls(container); });

  /** Brings the first block a control wrote into view. */
  export function reveal(key: string): boolean {
    const block = container?.querySelector<HTMLElement>(`[data-provenance="${CSS.escape(key)}"]`);
    if (!container || !block) return false;
    const behavior = prefersReducedMotion.current ? "auto" : "smooth";
    if (scrollable) container.scrollTo({ top: block.offsetTop - container.offsetTop - 24, behavior });
    else block.scrollIntoView({ block: "start", behavior });
    return true;
  }

  // Tag each rendered block with the setting that wrote it. This runs after sanitizing, so the HTML is the
  // same with and without provenance; walking `children` skips the `<!-- cxx:managed-* -->` markers for free.
  $effect(() => {
    const el = container;
    const entries = provenance;
    const active = new Set(activeKeys);
    // Read so the walk runs again after each render: every settings change replaces this HTML.
    const rendered = html;
    if (!el || entries === undefined || rendered === "") return;

    const blocks = [...el.children] as HTMLElement[];
    const headings = blocks.filter((node) => node.tagName === "H2" && node.dataset.sourceHeading !== "1");
    const owners = assignProvenance(
      entries,
      headings.map((node) => node.textContent ?? ""),
    );
    const labels = new Map(entries.map((entry) => [entry.key, entry.label]));

    let current: string | null = null;
    let seen = 0;
    for (const node of blocks) {
      if (node.tagName === "H2" && node.dataset.sourceHeading !== "1") {
        current = owners[seen] ?? null;
        seen += 1;
      }
      // The `---` between two modules belongs to neither of them, and must not
      // end the run either: the next heading is what starts the next block.
      const key = node.tagName === "HR" ? null : current;
      if (key === null) {
        node.removeAttribute("data-provenance");
        node.removeAttribute("data-provenance-label");
        node.removeAttribute("data-provenance-active");
        continue;
      }
      node.setAttribute("data-provenance", key);
      node.setAttribute("data-provenance-label", labels.get(key) ?? key);
      if (active.has(key)) node.setAttribute("data-provenance-active", "true");
      else node.removeAttribute("data-provenance-active");
    }
  });

  // Pointer only on purpose: focusable blocks would add a tab stop per section for what the settings side already tells.
  $effect(() => {
    const el = container;
    if (!el || !onBlockHover) return;
    const keyAt = (target: EventTarget | null): string | null =>
      target instanceof Element
        ? (target.closest("[data-provenance]")?.getAttribute("data-provenance") ?? null)
        : null;
    const onOver = (event: Event): void => onBlockHover(keyAt(event.target));
    const onOut = (): void => onBlockHover(null);
    el.addEventListener("mouseover", onOver);
    el.addEventListener("mouseleave", onOut);
    return () => {
      el.removeEventListener("mouseover", onOver);
      el.removeEventListener("mouseleave", onOut);
    };
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
  bind:this={container}
  role="region"
  aria-label={ariaLabel}
  tabindex={scrollable ? 0 : undefined}
  class={cn("md-prose", !reading && "md-prose-document", scrollable && "overflow-auto outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", className)}
>
  {#if body}
    {@html html}
  {:else}
    <p class="text-body-sm text-muted-foreground">Nothing written yet.</p>
  {/if}
</div>
