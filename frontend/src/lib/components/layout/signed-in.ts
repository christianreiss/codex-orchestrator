/**
 * Everything only a signed-in operator sees. The root layout imports this
 * module on demand, so the sign-in, password reset and setup screens do not
 * download the shell, Chatty, the command palette or the search modal.
 */
export { default as AppShell } from "./AppShell.svelte";
export { default as CommandPalette } from "$lib/components/command-palette/CommandPalette.svelte";
export { default as SearchModal } from "$lib/components/search-modal/SearchModal.svelte";
export { default as InsecureApprovalsAutoPopup } from "$lib/components/hosts/InsecureApprovalsAutoPopup.svelte";
