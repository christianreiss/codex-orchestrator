<script lang="ts">
  /** Claude's logo as a tab icon: only Claude Code reads this kind of document. The words are there for a pointer and a screen reader. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  let { class: className }: { class?: string } = $props();
</script>

<span class="inline-flex" title="Claude Code only"><EngineMark engine="claude" class={className} /><span class="sr-only">Claude Code only:</span></span>
