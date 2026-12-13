import { redirect } from "@sveltejs/kit";
import { resolve } from "$app/paths";
import type { PageLoad } from "./$types";

/** A project opens on its board; the old Identity page is now "About" in the header. */
export const load: PageLoad = ({ params }) => {
  redirect(307, resolve(`projects/${encodeURIComponent(params.slug)}/board`));
};
