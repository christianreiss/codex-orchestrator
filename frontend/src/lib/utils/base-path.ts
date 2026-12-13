import { resolve } from "$app/paths";

/**
 * The console's base path, "/admin". SvelteKit 3 removed `base` from `$app/paths`: links use
 * `resolve()`, and this is for reading a pathname back (`resolve("")` ends in a slash).
 */
export const base = resolve("").slice(0, -1);
