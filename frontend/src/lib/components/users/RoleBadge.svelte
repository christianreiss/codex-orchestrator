<script lang="ts">
  import { Badge, type BadgeVariant } from "#lib/components/ui/badge/index.ts";

  type Props = {
    role: string | null | undefined;
    label?: string;
    class?: string;
  };
  let { role, label, class: className }: Props = $props();

  /**
   * Shared Badge variants only (DESIGN.md VIS-1/VIS-4). A role is an
   * attribute, not a fault, so no role uses a status hue: owner is the solid
   * primary badge (apex role, weight not hue), admin and the operating roles
   * are secondary, viewer and user outline, as is any unknown role. The label
   * always names the role.
   */
  function variantFor(r: string | null | undefined): BadgeVariant {
    switch ((r ?? "").toLowerCase()) {
      case "owner":
        return "default";
      case "admin":
      case "fleet_operator":
      case "trusted_user":
        return "secondary";
      default:
        return "outline";
    }
  }

  const DEFAULT_LABELS: Record<string, string> = {
    owner: "Owner",
    admin: "Admin",
    viewer: "Viewer",
    fleet_operator: "Fleet Operator",
    trusted_user: "Trusted User",
    user: "User",
  };

  const displayLabel = $derived(label ?? DEFAULT_LABELS[(role ?? "").toLowerCase()] ?? role ?? "Unknown");
</script>

<Badge variant={variantFor(role)} class={className}>{displayLabel}</Badge>
