import adapter from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { buildVersion } from "./scripts/build-version.mjs";
import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, searchForWorkspaceRoot, type ProxyOptions } from "vite";
import type { IncomingMessage } from "node:http";

// The backend registers its API directly under /admin/* (no /api prefix —
// e.g. GET /admin/overview, POST /admin/prune-policy), the same base path
// this SvelteKit app's own pages live under (the sveltekit() options below
// pin paths.base to "/admin"). In production both are served by one Fastify
// process that can resolve the collision internally; in dev they're two
// servers, so path prefix alone can't tell "GET /admin/hosts, the page"
// from "GET /admin/hosts, the JSON the page's own fetch() just asked for".
//
// Vite's own dev-internal request space (/@fs/, /@id/, /.svelte-kit/,
// /node_modules/, HMR pings, …) isn't practically enumerable, so default to
// NOT proxying (let Vite's dev server handle it) and only proxy the one
// signal that's actually reliable: lib/api/client.ts always sets
// `Accept: application/json` on every real backend call, and nothing else
// in dev — page navigations, module/asset fetches, HMR — sends that.
//
// SSE is the one backend call that cannot carry that header: EventSource sends
// `Accept: text/event-stream` and offers no way to change it. It is just as
// reliable a signal — nothing in Vite's dev space asks for an event stream — so
// it is admitted alongside JSON rather than being answered by the dev server.
//
// A transfer download is the third: it returns file bytes, not an envelope, so
// lib/utils/download.ts asks for `application/octet-stream` explicitly. It is
// fetched rather than navigated to precisely so it CAN carry a distinguishing
// header — a plain `<a download>` would send a browser navigation Accept and be
// answered by the dev server with the SPA shell.
function bypassNonApi(req: IncomingMessage): string | undefined {
  const accept = req.headers.accept ?? "";
  const isApiCall =
    accept.includes("application/json") ||
    accept.includes("text/event-stream") ||
    accept.includes("application/octet-stream");
  return isApiCall ? undefined : req.url;
}

const adminProxy: ProxyOptions = {
  target: "http://127.0.0.1:8488",
  bypass: bypassNonApi,
};

// SvelteKit checks this on a failed lazy import. An older tab must recognize
// a new release, including a build made before its delivery commit exists.
const versionName = buildVersion(fileURLToPath(new URL(".", import.meta.url)));

export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({
        pages: "build",
        assets: "build",
        fallback: "index.html",
        precompress: false,
        strict: false,
      }),
      version: {
        name: versionName,
        // SvelteKit 3 polls for a new release every hour by default; the
        // console does not poll (DESIGN.md, live views). A failed lazy import
        // and a returning tab still check.
        pollInterval: 0,
      },
      paths: { base: "/admin" },
      appDir: "_app",
    })
  ],
  server: {
    port: 5173,
    strictPort: false,
    // `lib/agents/vocabulary.ts` imports docs/contracts/agent-states.json, the
    // one source shared with the Android app; the dev server must serve it.
    // `lib/components/accounts/account-state.ts` imports the account rules from the API's
    // import-free `account-view.ts`, so the console and the Android companion share one copy.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), "../docs/contracts/agent-states.json", "../api/src/services/account-view.ts"] },
    proxy: {
      "/admin/ws": { target: "ws://127.0.0.1:8488", ws: true },
      "/admin/browser/display": { target: "ws://127.0.0.1:8488", ws: true },
      "/admin/chat/voice/session": { target: "ws://127.0.0.1:8488", ws: true },
      "/admin": adminProxy,
    },
  },
});
