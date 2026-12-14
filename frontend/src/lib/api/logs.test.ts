import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";

import type { ChangesPage } from "./logs";
import type { AdminAuditLogRow, HostFqdnSummary } from "./types";

// `logs.ts` reaches the network only through the real `./client`, so `fetch` is
// the seam these tests stub. ESM resolves specifiers verbatim, though, and the
// extensionless "./client" it imports has no file behind it at runtime.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./client") return nextResolve("./client.ts", context);
    return nextResolve(specifier, context);
  },
});

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension that TypeScript rejects on a static import;
// hiding it behind a variable keeps both happy. Types come from the cast.
const logsModule: string = "./logs.ts";
const { buildHostLabelMap, changesQuery, hostsForLogsQuery } = (await import(
  logsModule
)) as typeof import("./logs");

const realFetch = globalThis.fetch;

/**
 * Answer every `fetch` call with `body` as JSON, handing back the list the
 * requested URLs are recorded into.
 */
function captureFetch(body: unknown): string[] {
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  return urls;
}

/** A builder's `queryFn`, callable without svelte-query's context argument. */
function queryFnOf<T>(options: unknown): () => Promise<T> {
  return (options as { queryFn: () => Promise<T> }).queryFn;
}

/** `/admin/logs` serves `{logs}` inside the admin ok envelope. */
const eventRow = {
  id: 12,
  host_id: 3,
  action: "host.restart",
  created_at: "2026-07-29T04:01:00Z",
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("changesQuery", () => {
  const filter = { q: "", host: "all", window: "all", prefix: "", page: 1, pageSize: 50 };

  it("asks the server for the page and leaves default filters out", async () => {
    const urls = captureFetch({ status: "ok", data: { logs: [eventRow], total: 9, action_groups: [{ value: "host", count: 9 }], oldest_at: "2026-01-01T00:00:00Z" } });
    const page = await queryFnOf<ChangesPage>(changesQuery(filter))();

    assert.deepEqual(urls, ["/admin/logs?limit=50&offset=0"]);
    assert.deepEqual(page, { rows: [eventRow], total: 9, actionGroups: [{ value: "host", count: 9 }], oldestAt: "2026-01-01T00:00:00Z" });
  });

  it("sends filters and the page offset, so older entries are found by the server", async () => {
    const urls = captureFetch({ status: "ok", data: { logs: [] } });
    await queryFnOf<ChangesPage>(changesQuery({ q: "needle", host: "system", window: "7d", prefix: "host", page: 3, pageSize: 50 }))();

    assert.deepEqual(urls, ["/admin/logs?limit=50&offset=100&q=needle&host=system&window=7d&prefix=host"]);
  });

  it("keys the query by every filter", () => {
    assert.notDeepEqual(changesQuery(filter).queryKey, changesQuery({ ...filter, window: "7d" }).queryKey);
    assert.notDeepEqual(changesQuery(filter).queryKey, changesQuery({ ...filter, page: 2 }).queryKey);
  });

  it("tolerates a non-array logs value and a null body", async () => {
    captureFetch({ status: "ok", data: { logs: "none" } });
    assert.deepEqual((await queryFnOf<ChangesPage>(changesQuery(filter))()).rows, []);
    captureFetch(null);
    assert.deepEqual((await queryFnOf<ChangesPage>(changesQuery(filter))()).rows, []);
  });
});

describe("hostsForLogsQuery", () => {
  it("requests the unfiltered hosts listing and narrows a bare array", async () => {
    const urls = captureFetch([
      { id: 1, fqdn: "edge-01.example", hostname: "edge-01", display_name: "Edge 01", status: "online" },
      { id: 2, hostname: "edge-02", display_name: "Edge 02" },
      { display_name: "Unbound" },
    ]);
    const options = hostsForLogsQuery();

    assert.deepEqual(options.queryKey, ["logs", "hosts-map"]);
    assert.equal(options.staleTime, 60_000);
    assert.deepEqual(await queryFnOf<HostFqdnSummary[]>(options)(), [
      { id: 1, fqdn: "edge-01.example", hostname: "edge-01", display_name: "Edge 01" },
      { id: 2, fqdn: "edge-02", hostname: "edge-02", display_name: "Edge 02" },
      { id: 0, fqdn: null, hostname: null, display_name: "Unbound" },
    ]);
    assert.deepEqual(urls, ["/admin/hosts"]);
  });

  it("reads the {hosts} envelope the endpoint actually serves", async () => {
    captureFetch({ status: "ok", data: { hosts: [{ id: 1, fqdn: "edge-01.example" }] } });

    assert.deepEqual(await queryFnOf<HostFqdnSummary[]>(hostsForLogsQuery())(), [
      { id: 1, fqdn: "edge-01.example", hostname: null, display_name: null },
    ]);
  });

  it("reads an {items} envelope", async () => {
    captureFetch({ items: [{ id: 2, fqdn: "edge-02.example" }] });

    assert.deepEqual(await queryFnOf<HostFqdnSummary[]>(hostsForLogsQuery())(), [
      { id: 2, fqdn: "edge-02.example", hostname: null, display_name: null },
    ]);
  });

  it("yields [] for a payload that is neither an array nor a known envelope", async () => {
    captureFetch({ rows: [{ id: 3, fqdn: "edge-03.example" }] });
    assert.deepEqual(await queryFnOf<HostFqdnSummary[]>(hostsForLogsQuery())(), []);

    captureFetch("edge-03.example");
    assert.deepEqual(await queryFnOf<HostFqdnSummary[]>(hostsForLogsQuery())(), []);
  });
});

describe("buildHostLabelMap", () => {
  it("prefers fqdn, then hostname, then display_name", () => {
    const map = buildHostLabelMap([
      { id: 1, fqdn: "edge-01.example", hostname: "edge-01", display_name: "Edge 01" },
      { id: 2, fqdn: null, hostname: "edge-02", display_name: "Edge 02" },
      { id: 3, fqdn: null, hostname: null, display_name: "Edge 03" },
    ]);

    assert.deepEqual(
      [...map],
      [
        ["1", "edge-01.example"],
        ["2", "edge-02"],
        ["3", "Edge 03"],
      ],
    );
  });

  it("falls back to Host #id when every name is blank or missing", () => {
    const map = buildHostLabelMap([
      { id: 4 },
      { id: "5", fqdn: "", hostname: "", display_name: "" },
      // hostsForLogsQuery hands id-less rows on as 0, which is a real key.
      { id: 0 },
    ]);

    assert.deepEqual(
      [...map],
      [
        ["4", "Host #4"],
        ["5", "Host #5"],
        ["0", "Host #0"],
      ],
    );
  });

  it("skips rows with no id", () => {
    // `HostFqdnSummary` requires an id, so id-less rows only reach this guard
    // from an untyped payload; the cast reproduces one.
    const rows = [
      { id: 1, fqdn: "edge-01.example" },
      { id: null, fqdn: "orphan.example" },
      { fqdn: "ghost.example" },
    ] as unknown as HostFqdnSummary[];

    assert.deepEqual([...buildHostLabelMap(rows)], [["1", "edge-01.example"]]);
  });
});
