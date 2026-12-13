import { error, redirect } from "@sveltejs/kit";
import { resolve } from "$app/paths";
import { base } from "#lib/utils/base-path.ts";
import { legacyTarget } from "#lib/legacy-admin-routes.ts";
import type { PageLoad } from "./$types";

/** Retired URLs redirect here; anything else is a real 404. */
export const load: PageLoad = ({ url }) => {
  const path = base && url.pathname.startsWith(base) ? url.pathname.slice(base.length) : url.pathname;
  // `url.hash` throws while SvelteKit pre-resolves a load; fall back to the live location.
  let hash = "";
  try { hash = url.hash; } catch { hash = typeof location === "undefined" ? "" : location.hash; }
  const target = legacyTarget(path, url.searchParams, hash);
  if (target) redirect(308, resolve(target.slice(1)));
  error(404, "Page not found");
};
