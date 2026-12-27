<script lang="ts">
  import { Switch as SwitchPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = SwitchPrimitive.RootProps;
  // Bindable so a caller can hold the state itself (a function binding keeps
  // the switch on the confirmed value while a confirmation is open).
  let { class: className, checked = $bindable(false), ...rest }: Props = $props();
</script>

<SwitchPrimitive.Root
  bind:checked
  class={cn(
    "peer group inline-flex h-6 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  {...rest}
>
  <!-- Off is an outline with a small thumb, on a filled track with a full one, so the two differ in shape and
       not only in colour. The track stays put when the button's touch target grows; the thumb leans towards the press. -->
  <span aria-hidden="true" class="pointer-events-none inline-flex h-[1.375rem] w-[2.375rem] shrink-0 items-center rounded-full border-2 border-input bg-secondary px-0.5 transition-colors duration-200 ease-operator group-hover:bg-border group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary group-hover:group-data-[state=checked]:border-primary/90 group-hover:group-data-[state=checked]:bg-primary/90">
    <SwitchPrimitive.Thumb
      class="block h-3 w-3 rounded-full transition-[translate,width,height,background-color] duration-200 ease-operator data-[state=unchecked]:translate-x-0 data-[state=unchecked]:bg-input data-[state=checked]:h-3.5 data-[state=checked]:w-3.5 data-[state=checked]:translate-x-4 data-[state=checked]:bg-primary-foreground group-active:data-[state=unchecked]:h-3.5 group-active:data-[state=unchecked]:w-3.5"
    />
  </span>
</SwitchPrimitive.Root>
