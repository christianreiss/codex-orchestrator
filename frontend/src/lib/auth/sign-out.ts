import { goto } from "$app/navigation";
import { resolve } from "$app/paths";
import { toast } from "svelte-sonner";
import { authActions } from "#lib/stores/auth.ts";
import { forgetPush } from "#lib/chat/push.ts";

export async function signOut(): Promise<void> {
  // While the session still lets the server be told.
  await forgetPush().catch(() => {});
  try {
    await authActions.logout();
  } catch {
    toast.error("Could not confirm sign-out", {
      description: "Check your connection and try signing out again.",
    });
    return;
  }
  await goto(resolve("login"));
}
