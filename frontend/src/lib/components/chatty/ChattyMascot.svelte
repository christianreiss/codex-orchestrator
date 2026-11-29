<script lang="ts">
  /**
   * Chatty's face, shared by the launcher, the panel header and the empty
   * state. `thinking` runs the existing 1.8 s ponder (a functional "working"
   * cue, VIS-5), removed under reduced motion. Further poses are phase B.
   */
  let { size = 24, thinking = false, class: className = "" }: { size?: number; thinking?: boolean; class?: string } = $props();
</script>

<svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" class="chatty-mascot {className}" class:thinking>
  <path d="M10 8h28a5 5 0 0 1 5 5v20a5 5 0 0 1-5 5H22l-9 6v-6h-3a5 5 0 0 1-5-5V13a5 5 0 0 1 5-5Z" fill="currentColor" />
  <g fill="var(--chatty-face, #142020)"><circle cx="17" cy="22" r="2.4"/><circle cx="31" cy="22" r="2.4"/></g><!-- slop-ok: Chatty mascot artwork -->
  <path d="M18 29q6 5 12 0" fill="none" stroke="var(--chatty-face, #142020)" stroke-width="2.4" stroke-linecap="round"/><!-- slop-ok: Chatty mascot artwork -->
</svg>

<style>
  .chatty-mascot { flex-shrink: 0; color: hsl(var(--primary)); }
  .thinking { animation: ponder 1.8s ease-in-out infinite; transform-origin: 50% 60%; }
  @keyframes ponder { 50% { transform: rotate(-5deg) translateY(-2px); } }
  @media (prefers-reduced-motion: reduce) { .thinking { animation: none; } }
</style>
