<script lang="ts">
  /**
   * Discrete single-value slider over the bits-ui primitive.
   *
   * Steps are integers 0..max, so the thumb can only ever land on a real level
   * -- a security posture has no meaning between two bands. Tick marks make the
   * available positions visible rather than something you discover by dragging.
   *
   * Deliberately no colour ramp: the design spec reserves semantic colour for
   * real state, and a red-at-maximum track would editorialise a setting the
   * operator chose. Risk is communicated by the level's label and description.
   */
  import { Slider as SliderPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    value: number;
    max?: number;
    disabled?: boolean;
    id?: string;
    "aria-label"?: string;
    class?: string;
    onValueChange: (value: number) => void;
  };

  let {
    value,
    max = 4,
    disabled = false,
    id,
    "aria-label": ariaLabel,
    class: className,
    onValueChange,
  }: Props = $props();

  const ticks = $derived(Array.from({ length: max + 1 }, (_, i) => i));
</script>

<SliderPrimitive.Root
  type="single"
  {id}
  {value}
  {disabled}
  min={0}
  {max}
  step={1}
  onValueChange={(next) => onValueChange(Number(next))}
  class={cn("relative flex w-full touch-none select-none items-center py-2", className)}
>
  <span class="relative h-1.5 w-full grow overflow-hidden rounded-full bg-secondary">
    <SliderPrimitive.Range class="absolute h-full bg-primary" />
  </span>
  {#each ticks as tick (tick)}
    <SliderPrimitive.Tick
      index={tick}
      class="absolute size-1 -translate-x-1/2 rounded-full bg-border data-[bounded]:bg-primary-foreground/60"
    />
  {/each}
  <SliderPrimitive.Thumb
    index={0}
    aria-label={ariaLabel}
    class="relative block size-4 rounded-full border-2 border-primary bg-background shadow-hairline ring-offset-background transition-[box-shadow,transform] hover:scale-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:size-11 pointer-coarse:border-transparent pointer-coarse:bg-transparent pointer-coarse:shadow-none pointer-coarse:after:absolute pointer-coarse:after:inset-[13px] pointer-coarse:after:rounded-full pointer-coarse:after:border-2 pointer-coarse:after:border-primary pointer-coarse:after:bg-background pointer-coarse:after:content-['']"
  />
</SliderPrimitive.Root>
