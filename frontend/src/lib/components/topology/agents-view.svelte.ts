/**
 * State for the merged Agents page: one set of filters, one selection and one
 * inspector shared by the Live (conversation workspace) and Graph (topology)
 * views. Must be constructed during component initialisation (it owns queries
 * and effects).
 */
import type { Engine } from "../../constants/engines";
import { onMount, untrack } from "svelte";
import { get } from "svelte/store";
import { authStore } from "#lib/stores/auth.ts";
import { page } from "$app/state";
import { goto } from "$app/navigation";
import { topologyQuery, type Topology } from "#lib/api/topology.ts";
import { emptyGhostState, filterGraph, graphModel, summarize, trackGhosts, type GhostState } from "#lib/topology/model.ts";
import { graphAgentState, statusFilter, type StateSource } from "#lib/topology/agent-state.ts";
import type { TopologyAgent } from "#lib/api/topology.ts";
import type TopologyGraph from "./TopologyGraph.svelte";

export type AgentsViewName = "live" | "graph";
type EngineFilter = "all" | Engine;

const PREFS_KEY = "topology-view-v1";

class AgentsView {
  readonly #actorId = get(authStore).user?.id;
  readonly #prefsKey = this.#actorId == null ? null : `${PREFS_KEY}:${this.#actorId}`;
  readonly topology = topologyQuery();

  // One shared filter row.
  search = $state("");
  engine = $state<EngineFilter>("all");
  // Graph view.
  grouping = $state<'project' | 'connection'>('connection');
  layout = $state<"radial" | "list">("radial");
  status = $state("all");
  host = $state("all");
  collapsed = $state(new Set<string>());
  fullscreen = $state(false);
  graph = $state<TopologyGraph>();
  // The conversation drawer that sits beside the graph.
  chatId = $state<string | null>(null);
  chatOpen = $state(false);
  // The one Start agent sheet of both views, optionally for one host.
  startHost = $state<number | undefined>();
  startOpen = $state(false);

  now = $state(Date.now());
  ghostState = $state<GhostState>(emptyGhostState());
  selectedId = $state<string | null>(page.url.searchParams.get("node"));
  #latest: Topology | undefined;
  #prefsLoaded = $state(false);

  /**
   * The Chats rows and daemon join, set once by the page that owns the conversation host: the
   * Graph says the same state word as the list (AGENTS-14). Null: the topology's presence.
   */
  stateSource: (() => StateSource | null) | null = null;
  /** An agent node's `agent_state` code. */
  stateOf = (node: TopologyAgent) => graphAgentState(node, this.stateSource?.());

  view = $derived<AgentsViewName>(page.url.searchParams.get("view") === "graph" ? "graph" : "live");
  model = $derived(graphModel(this.topology.data, this.ghostState, this.now));
  visibleModel = $derived(
    filterGraph(this.model, { engine: this.engine, status: this.status, host: this.host }, this.collapsed, this.stateOf),
  );
  summary = $derived(summarize(this.topology.data));
  selectedItem = $derived(
    this.selectedId ? ([...this.model.communicators, ...this.model.agents].find((item) => item.node.id === this.selectedId) ?? null) : null,
  );
  filtersActive = $derived(
    this.search !== "" || this.engine !== "all" || this.status !== "all" || this.host !== "all" || this.collapsed.size > 0,
  );

  constructor() {
    // The graph's ghosts age on this clock; it only runs while the Graph is shown and the page is visible.
    $effect(() => {
      if (this.view !== "graph") return;
      let timer: ReturnType<typeof setInterval> | undefined;
      const sync = () => {
        clearInterval(timer);
        timer = document.visibilityState === "hidden" ? undefined : setInterval(() => (this.now = Date.now()), 1000);
        this.now = Date.now();
      };
      sync();
      document.addEventListener("visibilitychange", sync);
      return () => { clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
    });
    // Nodes that just left stay on the canvas, faded, for a few seconds.
    $effect(() => {
      const data = this.topology.data;
      if (!data) return;
      this.#latest = data;
      this.ghostState = trackGhosts(untrack(() => this.ghostState), data, Date.now());
    });
    // Ghosts also age out on the clock, not only when the next snapshot lands.
    $effect(() => {
      void this.now;
      const current = untrack(() => this.ghostState);
      if (current.ghosts.size === 0 || !this.#latest) return;
      const next = trackGhosts(current, this.#latest, Date.now());
      if (next.ghosts.size !== current.ghosts.size) this.ghostState = next;
    });
    // A selection that no longer exists (and has no ghost) is dropped.
    $effect(() => {
      if (this.selectedId && this.topology.data && !this.selectedItem) this.select(null);
    });
    onMount(() => {
      try {
        const scoped = this.#prefsKey ? localStorage.getItem(this.#prefsKey) : null;
        // Historic preferences have no owner. Only their presentation settings are shared.
        const saved = JSON.parse(scoped ?? localStorage.getItem(PREFS_KEY) ?? "null");
        if (saved?.view === "list" || saved?.view === "radial") this.layout = saved.view;
        if (saved?.grouping === 'connection') this.grouping = 'connection';
        else if (['project', 'host', 'scopes'].includes(saved?.grouping)) this.grouping = 'project';
        const f = scoped ? saved?.filters : null;
        if (f) {
          if (typeof f.engine === "string") this.engine = f.engine;
          // Saved raw presence codes ("listening", "idle") predate the state words.
          this.status = statusFilter(f.status);
          if (typeof f.host === "string") this.host = f.host;
        }
      } catch { /* Storage is optional. */ }
      this.#prefsLoaded = true;
    });
    $effect(() => {
      if (!this.#prefsLoaded || !this.#prefsKey) return;
      const payload = JSON.stringify({ view: this.layout, grouping: this.grouping, filters: { engine: this.engine, status: this.status, host: this.host } });
      try { localStorage.setItem(this.#prefsKey, payload); } catch { /* Storage is optional. */ }
    });
  }

  setView(next: AgentsViewName) {
    const url = new URL(page.url.href);
    if (next === "graph") url.searchParams.set("view", "graph");
    else url.searchParams.delete("view");
    void goto(url, { reset: false });
  }

  select(id: string | null) {
    this.selectedId = id;
    const url = new URL(page.url.href);
    if (id) url.searchParams.set("node", id);
    else url.searchParams.delete("node");
    goto(url, { shallow: true, replace: true, state: {} }).catch(() => {
      /* The router is not ready during the first paint; selection still works. */
    });
  }

  openChat(id: string) {
    this.select(null);
    this.chatId = id;
    this.chatOpen = true;
  }

  startAgent(host?: number) {
    this.startHost = host;
    this.startOpen = true;
  }

  toggleCollapsed(id: string) {
    const next = new Set(this.collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.collapsed = next;
  }

  resetFilters() {
    this.search = "";
    this.engine = "all";
    this.status = "all";
    this.host = "all";
    this.collapsed = new Set();
  }
}

export type { AgentsView };
export function createAgentsView(): AgentsView {
  return new AgentsView();
}
