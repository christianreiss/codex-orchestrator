<script lang="ts" module>
  /** What Chatty's face shows; the panel derives it from the active request's phase. */
  export type MascotPose = "idle" | "thinking" | "needs-you" | "done" | "trouble";
</script>

<script lang="ts">
  /**
   * Chatty's face, shared by the launcher, the panel header and the empty
   * state. The pose is a functional cue (VIS-5), never decoration: eyes and
   * mouth swap between static shapes with a cross-fade of at most 120 ms, and
   * `thinking` ponders three times for 1.8 s and then holds still. Reduced motion
   * removes the ponder and the fade; the shapes still change.
   */
  let { size = 24, pose = "idle", thinking = false, class: className = "" }: { size?: number; pose?: MascotPose; thinking?: boolean; class?: string } = $props();
  const shown = $derived<MascotPose>(thinking ? "thinking" : pose);
  const face = "hsl(var(--primary-foreground))";
  /** Below 32 px the 2.4 unit strokes thin to about a pixel; thicker lines keep the poses readable in the header. */
  const stroke = $derived(size < 32 ? 3.4 : 2.4);
  const eye = $derived(size < 32 ? 3 : 2.4);
</script>

<svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" class="chatty-mascot {className}" class:thinking={shown === "thinking"} data-pose={shown}>
  <path d="M10 8h28a5 5 0 0 1 5 5v20a5 5 0 0 1-5 5H22l-9 6v-6h-3a5 5 0 0 1-5-5V13a5 5 0 0 1 5-5Z" fill="currentColor" />
  <!-- idle: open eyes, a small smile -->
  <g class="pose" class:on={shown === "idle"}>
    <g fill={face}><circle cx="17" cy="22" r={eye}/><circle cx="31" cy="22" r={eye}/></g>
    <path d="M18 29q6 5 12 0" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
  </g>
  <!-- thinking: eyes up and to the side, mouth pursed -->
  <g class="pose" class:on={shown === "thinking"}>
    <g fill={face}><circle cx="19" cy="20" r={eye}/><circle cx="33" cy="20" r={eye}/></g>
    <path d="M21 30h6" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
  </g>
  <!-- needs-you: wide eyes, raised brows, a small "o" -->
  <g class="pose" class:on={shown === "needs-you"}>
    <g fill={face}><circle cx="17" cy="22" r="3"/><circle cx="31" cy="22" r="3"/></g>
    <path d="M13.5 16.5l6-1.5M34.5 16.5l-6-1.5" fill="none" stroke={face} stroke-width="2" stroke-linecap="round"/>
    <circle cx="24" cy="30.5" r="2.2" fill="none" stroke={face} stroke-width="2.2"/>
  </g>
  <!-- done: content, closed eyes, a wider smile -->
  <g class="pose" class:on={shown === "done"}>
    <path d="M14 22.5q3-3 6 0M28 22.5q3-3 6 0" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
    <path d="M17 28q7 6.5 14 0" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
  </g>
  <!-- trouble: flat eyes, a wavering mouth -->
  <g class="pose" class:on={shown === "trouble"}>
    <path d="M14.5 22h5M28.5 22h5" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
    <path d="M18 31q3-3 6 0t6 0" fill="none" stroke={face} stroke-width={stroke} stroke-linecap="round"/>
  </g>
</svg>

<style>
  .chatty-mascot { flex-shrink: 0; color: hsl(var(--primary)); }
  .pose { opacity: 0; transition: opacity 120ms ease-out; }
  .pose.on { opacity: 1; }
  .thinking { animation: ponder 1.8s ease-in-out 3; transform-origin: 50% 60%; }
  @keyframes ponder { 50% { transform: rotate(-5deg) translateY(-2px); } }
  @media (prefers-reduced-motion: reduce) { .thinking { animation: none; } .pose { transition: none; } }
</style>
