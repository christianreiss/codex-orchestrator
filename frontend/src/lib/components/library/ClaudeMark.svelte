<script lang="ts">
  /** Claude's logo as a tab icon: only Claude reads this kind of document. The words are there for a pointer anywhere on the tab, and for a screen reader. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  let { class: className }: { class?: string } = $props();
</script>

<span class="inline-flex after:absolute after:inset-0" title="Claude only"><EngineMark engine="claude" class={className} /><span class="sr-only">Claude only:</span></span>
