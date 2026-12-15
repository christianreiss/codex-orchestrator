<script lang="ts">
  /**
   * A hostname that wraps only at DNS label boundaries (DESIGN Hosts row, C-10): each label with its
   * dot is one unbreakable unit, so "lab-01.example.net" never breaks after "lab-" or inside
   * "example". A label longer than the line still wraps inside itself rather than overflow. The
   * text is the name unchanged, so selection and copy give the hostname as it is.
   */
  let { name }: { name: string } = $props();
  const labels = $derived(name.split("."));
</script>

{#each labels as label, i (i)}{#if i > 0}<wbr />{/if}<span class="inline-block max-w-full [overflow-wrap:anywhere] [text-decoration:inherit]" data-host-label>{label}{i < labels.length - 1 ? "." : ""}</span>{/each}
