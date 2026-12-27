<script lang="ts">
  /**
   * The connection tree as a radial map: the server in the middle, hosts on the first ring, their agents
   * beyond. An agent is its engine's logo in the engine's colour with the state mark of the list; lines stay
   * neutral. Drag to pan; wheel, pinch or buttons to zoom; arrow keys walk from node to node.
   */
  import { onMount, tick, untrack } from "svelte";
  import { asset } from "$app/paths";
  import MinusIcon from "@lucide/svelte/icons/minus";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import ScanIcon from "@lucide/svelte/icons/scan";
  import ServerIcon from "@lucide/svelte/icons/server";
  import claudeLogo from "#lib/assets/engines/claude.svg?no-inline";
  import codexLogo from "#lib/assets/engines/codex.svg?no-inline";
  import grokLogo from "#lib/assets/engines/grok.svg?no-inline";
  import kimiLogo from "#lib/assets/engines/kimi.svg?no-inline";
  import { hostShort, MARK } from "#lib/components/agents/inbox-text.ts";
  import { engineLabel, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { cloudContours, type Rect } from "#lib/topology/clouds.ts";
  import { radialLayout, traversalOrder, SERVER_ID, polar, type PlacedNode } from "#lib/topology/layout.ts";
  import { communicatorLabel, matchesQuery, nodeState, truncate, type GraphModel } from "#lib/topology/model.ts";
  import type { TopologyAgent, TopologyCommunicator } from "#lib/api/topology.ts";
  import { presenceState } from "#lib/topology/agent-state.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  type LegendMark = "attention" | "working" | "on" | "waiting" | "off" | "gone";
  type Props = {
    /** Outlines around the agents of one project and directory. */
    clouds?: Array<{ id: string; title: string; project: string; color: string; members: string[] }>;
    model: GraphModel;
    selectedId: string | null;
    query?: string;
    onselect: (id: string | null) => void;
    /** An agent node's `agent_state` code: the Chats list's word (AGENTS-14). */
    stateOf?: (node: TopologyAgent) => string;
    /** That word, with the running time while a turn runs. */
    stateText?: (node: TopologyAgent) => string;
    /** The server says this agent waits for the operator (AGT-2). */
    needsYou?: (node: TopologyAgent) => boolean;
  };
  let { model, selectedId, query = "", onselect, clouds = [], stateOf = presenceState, stateText = (node) => term("agent_state", stateOf(node)) ?? node.presence, needsYou = () => false }: Props = $props();
  const uid = $props.id();
  const LOGOS: Record<Engine, string> = { codex: codexLogo, claude: claudeLogo, grok: grokLogo, kimi: kimiLogo };
  /** The engines of the agents that are drawn; only their logos are needed. */
  const drawn = $derived([...new Set(model.agents.map((item) => item.node.engine).filter(isEngine))]);

  // ── geometry ────────────────────────────────────────────────────────────────
  // The model is rebuilt every second (ghosts fade on the clock); the layout only
  // when the shape of the tree changes, so nodes are not re-slotted for nothing.
  const structure = $derived(
    JSON.stringify([model.communicators.map((item) => item.node.id), model.agents.map((item) => [item.node.id, item.node.association.parent_id])]),
  );
  const layout = $derived.by(() => {
    void structure;
    return untrack(() =>
      radialLayout(
        model.communicators.map((item) => ({ id: item.node.id })),
        model.agents.map((item) => ({ id: item.node.id, parent: item.node.association.parent_id })),
      ),
    );
  });
  const order = $derived(traversalOrder(layout));

  let width = $state(800);
  let height = $state(600);
  let legendHeight = $state(0);
  /** The drawing stands in the room above the legend, so no node or name lies behind it. */
  const middle = $derived((height - Math.min(legendHeight ? legendHeight + 16 : 0, height * 0.3)) / 2);
  let zoom = $state(1);
  let panX = $state(0);
  let panY = $state(0);
  const RADIUS = { server: 26, communicator: 22, agent: 16 } as const;
  /** On a narrow canvas names stand above or below their node: beside it they would leave the picture. */
  const narrow = $derived(width < 560);
  const agentName = (item: GraphModel["agents"][number]) => truncate(item.node.name, narrow ? 14 : 18);
  const hostName = (item: GraphModel["communicators"][number]) => communicatorLabel(narrow ? { ...item.node, host: hostShort(item.node.host) } : item.node);
  /** A name's width in px at 12 px, near enough to leave room for it. */
  const textWidth = (text: string) => text.length * 6.7;
  /** The largest scale at which every node and its name are inside the canvas. */
  const fit = $derived.by(() => {
    let best = 1.4;
    for (const item of model.agents) {
      const node = layout.nodes.get(item.node.id);
      if (!node) continue;
      const beside = !narrow && Math.abs(Math.sin(node.angle)) > 0.3;
      const text = beside ? textWidth(agentName(item)) + 10 : textWidth(agentName(item)) / 2 - 12;
      best = Math.min(best, (width / 2 - text) / (Math.abs(node.x) + 24), (middle - (beside ? 10 : 26)) / (Math.abs(node.y) + 20));
    }
    for (const item of model.communicators) {
      const node = layout.nodes.get(item.node.id);
      if (node) best = Math.min(best, (width / 2 - 40) / (Math.abs(node.x) + 26), (middle - 42) / (Math.abs(node.y) + 26));
    }
    return Math.max(0.2, best);
  });
  const scale = $derived(fit * zoom);
  /**
   * The size of a name in the drawing's units: at least 12 px on screen however small the drawing is, and
   * growing slower than the drawing, so zooming in makes room for more names.
   */
  const ink = $derived(Math.min(5, Math.ceil((scale < 1 ? 1 / scale : 1 / Math.sqrt(scale)) * 10) / 10));

  // A node's transparent hit circle covers at least 44 CSS px on a coarse pointer at any zoom (ACC-3);
  // its drawing keeps the graph's scale.
  let coarse = $state(false);
  $effect(() => {
    const media = matchMedia("(any-pointer: coarse)");
    coarse = media.matches;
    const listener = () => (coarse = media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  });
  const hitRadius = (drawn: number) => (coarse ? Math.max(drawn, 22.5 / scale) : drawn);

  // ── motion: nodes glide to their slot; edges follow them ────────────────────
  let reduced = $state(false);
  let shown = $state<Record<string, { x: number; y: number }>>({});
  let frame = 0;
  $effect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    reduced = media.matches;
    const listener = () => (reduced = media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  });
  $effect(() => {
    const nodes = layout.nodes;
    const skipMotion = reduced;
    untrack(() => {
      const next = { ...shown };
      for (const [id, node] of nodes) {
        if (next[id]) continue;
        // A new node grows out of whatever it hangs from.
        const parent = node.parent ? (next[node.parent] ?? nodes.get(node.parent)) : null;
        next[id] = skipMotion ? { x: node.x, y: node.y } : { x: parent?.x ?? 0, y: parent?.y ?? 0 };
      }
      for (const id of Object.keys(next)) if (!nodes.has(id)) delete next[id];
      shown = next;
      if (skipMotion) {
        const exact: Record<string, { x: number; y: number }> = {};
        for (const [id, node] of nodes) exact[id] = { x: node.x, y: node.y };
        shown = exact;
      } else if (!frame) frame = requestAnimationFrame(step);
    });
  });
  function step() {
    frame = 0;
    let moving = false;
    const next: Record<string, { x: number; y: number }> = {};
    for (const [id, target] of layout.nodes) {
      const current = shown[id] ?? { x: target.x, y: target.y };
      const dx = target.x - current.x;
      const dy = target.y - current.y;
      if (Math.abs(dx) < 0.3 && Math.abs(dy) < 0.3) {
        next[id] = { x: target.x, y: target.y };
      } else {
        next[id] = { x: current.x + dx * 0.18, y: current.y + dy * 0.18 };
        moving = true;
      }
    }
    shown = next;
    if (moving) frame = requestAnimationFrame(step);
  }
  $effect(() => () => { cancelAnimationFrame(frame); cancelAnimationFrame(viewFrame); });

  const at = (id: string) => shown[id] ?? layout.nodes.get(id) ?? { x: 0, y: 0 };

  function edgePath(from: PlacedNode, to: PlacedNode): string {
    const a = at(from.id);
    const b = at(to.id);
    if (from.kind === "server") return `M${a.x},${a.y} L${b.x},${b.y}`;
    const radiusTo = Math.hypot(b.x, b.y);
    const radiusFrom = Math.hypot(a.x, a.y);
    const angleFrom = Math.atan2(a.x, -a.y);
    const control = polar(radiusFrom + (radiusTo - radiusFrom) * 0.55, angleFrom);
    return `M${a.x},${a.y} Q${control.x},${control.y} ${b.x},${b.y}`;
  }

  // ── pan, zoom ───────────────────────────────────────────────────────────────
  let surface = $state<HTMLDivElement | null>(null);
  let dragging = $state(false);
  let drag: { x: number; y: number; panX: number; panY: number } | null = null;
  function zoomAround(factor: number, cx = width / 2, cy = middle) {
    const next = Math.min(8, Math.max(0.25, zoom * factor));
    const k = next / zoom;
    // Keep the world point under (cx, cy) fixed.
    panX = cx - width / 2 - (cx - width / 2 - panX) * k;
    panY = cy - middle - (cy - middle - panY) * k;
    zoom = next;
  }
  /** Moves the view instead of jumping, so the eye keeps its place. */
  let viewFrame = 0;
  function glide(x: number, y: number, z = zoom) {
    cancelAnimationFrame(viewFrame);
    const from = { x: panX, y: panY, z: zoom };
    const length = motionMs(240);
    const start = performance.now();
    const move = (now: number) => {
      const part = length ? Math.min(1, Math.max(0, now - start) / length) : 1;
      const eased = 1 - (1 - part) ** 3;
      panX = from.x + (x - from.x) * eased;
      panY = from.y + (y - from.y) * eased;
      zoom = from.z + (z - from.z) * eased;
      if (part < 1) viewFrame = requestAnimationFrame(move);
    };
    move(start);
  }
  export function centerSelection() {
    const pos = selectedId ? shown[selectedId] : null;
    if (pos) glide(-pos.x * scale, -pos.y * scale);
  }
  // On a phone the details open over the lower part of the map: the chosen node moves up into what is left.
  $effect(() => {
    const id = selectedId;
    if (!id) return;
    void tick().then(() => {
      const card = document.querySelector<HTMLElement>("[data-docked-inspector]:not(.hidden)")?.getBoundingClientRect();
      const area = surface?.getBoundingClientRect();
      const node = untrack(() => layout.nodes.get(id));
      if (!card || !area || !node || card.left >= area.right || card.top >= area.bottom) return;
      const free = card.top - area.top;
      if (free > 80 && middle + panY + node.y * scale > free - 48) glide(panX, free / 2 - middle - node.y * scale);
    });
  });
  $effect(() => {
    const el = surface;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomAround(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });
  let suppressClick = false;
  /** Pointers on the canvas; two of them pinch. */
  const pointers = new Map<number, { x: number; y: number }>();
  let span = 0;
  function pointerDown(event: PointerEvent) {
    if (event.button !== 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    span = 0;
    drag = { x: event.clientX, y: event.clientY, panX, panY };
  }
  function pointerMove(event: PointerEvent) {
    if (!pointers.has(event.pointerId) || !drag) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2 && surface) {
      const [a, b] = [...pointers.values()];
      const now = Math.hypot(a.x - b.x, a.y - b.y);
      const rect = surface.getBoundingClientRect();
      if (span) zoomAround(now / span, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top);
      span = now;
      dragging = true;
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!dragging) {
      if (Math.hypot(dx, dy) < 5) return;
      dragging = true;
      // Capture only once it is a drag: capturing on press would retarget the
      // click that follows a plain tap on a node.
      surface?.setPointerCapture(event.pointerId);
    }
    panX = drag.panX + dx;
    panY = drag.panY + dy;
  }
  function release(event: PointerEvent) {
    pointers.delete(event.pointerId);
    span = 0;
    const [rest] = pointers.values();
    drag = rest ? { x: rest.x, y: rest.y, panX, panY } : null;
    if (!rest) dragging = false;
  }
  function pointerUp(event: PointerEvent) {
    const wasDrag = dragging;
    const pressed = pointers.has(event.pointerId);
    release(event);
    if (wasDrag) {
      surface?.releasePointerCapture?.(event.pointerId);
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
      return;
    }
    // A tap on empty canvas clears the selection.
    if (pressed && (event.target as Element).closest("[data-node], button") === null) onselect(null);
  }
  const choose = (id: string, selected: boolean) => {
    if (!suppressClick) onselect(selected ? null : id);
  };

  // ── keyboard ────────────────────────────────────────────────────────────────
  let hoverId = $state<string | null>(null);
  let focusId = $state<string | null>(null);
  const tabStop = $derived(selectedId && order.includes(selectedId) ? selectedId : (order[0] ?? null));
  function focusNode(id: string | undefined) {
    if (!id) return;
    surface?.querySelector<SVGGElement>(`[data-node="${CSS.escape(id)}"]`)?.focus();
  }
  function keydown(event: KeyboardEvent, id: string) {
    const index = order.indexOf(id);
    const parent = layout.nodes.get(id)?.parent ?? null;
    const first = order.find((candidate) => layout.nodes.get(candidate)?.parent === id);
    const handled = (fn: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      fn();
    };
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        return handled(() => focusNode(order[Math.min(order.length - 1, index + 1)]));
      case "ArrowLeft":
      case "ArrowUp":
        return handled(() => focusNode(order[Math.max(0, index - 1)]));
      case "Home":
        return handled(() => focusNode(order[0]));
      case "End":
        return handled(() => focusNode(order[order.length - 1]));
      case "PageDown":
        return handled(() => focusNode(first));
      case "PageUp":
        return handled(() => focusNode(parent && parent !== SERVER_ID ? parent : undefined));
      case "Enter":
      case " ":
        return handled(() => onselect(id === selectedId ? null : id));
      case "Escape":
        if (selectedId) return handled(() => onselect(null));
    }
  }
  function surfaceKey(event: KeyboardEvent) {
    if (event.key === "+" || event.key === "=") zoomAround(1.25);
    else if (event.key === "-" || event.key === "_") zoomAround(0.8);
    else if (event.key === "0") glide(0, 0, 1);
  }

  // ── presentation helpers ────────────────────────────────────────────────────
  const engineColor = (engine: string) => (isEngine(engine) ? `hsl(var(--persona-${engine}))` : "hsl(var(--muted-foreground))");
  const gone = (item: GraphModel["agents"][number]) => item.ghost !== null || ["offline", "ended"].includes(stateOf(item.node));
  /** The list's marks (AGT-3), and amber when the agent waits for the operator. */
  const markOf = (item: GraphModel["agents"][number]) => (item.ghost ? undefined : needsYou(item.node) ? "attention" : MARK[stateOf(item.node)]);
  /** What a host says under its name: its agents, or why it is not simply there. */
  function hostLine(item: GraphModel["communicators"][number]): string {
    const amount = item.node.agent_ids.length;
    if (item.ghost) return "disconnected";
    if (item.node.health !== "live") return item.node.health === "stale" ? "gone quiet" : "closing";
    return `${amount} ${amount === 1 ? "agent" : "agents"}`;
  }
  /** With a selection, only the lines touching it stay at full strength. */
  const selectedParent = $derived(selectedId ? (layout.nodes.get(selectedId)?.parent ?? null) : null);
  const onPath = (childId: string, parentId: string) => selectedId !== null && (childId === selectedId || parentId === selectedId || childId === selectedParent);
  const edgeStrength = (childId: string, parentId: string) => (selectedId === null ? 0.42 : onPath(childId, parentId) ? 0.9 : 0.2);
  const dimmed = (id: string, node: TopologyAgent | TopologyCommunicator) => query.trim() !== "" && !matchesQuery(node, query) && id !== selectedId;

  // ── names ───────────────────────────────────────────────────────────────────
  type Place = { x: number; y: number; anchor: "start" | "middle" | "end" };
  /** Where a name may stand at its node, best place first, each with the box it takes: outwards, one line further out, then on the other side. */
  function placesOf(node: PlacedNode, text: string): Array<Place & { box: Rect }> {
    const high = 9 * ink;
    const wide = textWidth(text) * ink;
    const ux = Math.sin(node.angle);
    const uy = -Math.cos(node.angle);
    const box = (left: number, top: number): Rect => ({ left: node.x + left - 2, right: node.x + left + wide + 2, top: node.y + top - 2, bottom: node.y + top + high + 2 });
    const stacked = (above: boolean, row: number) => {
      const further = row * high * 1.45;
      const y = above ? -22 - further : 22 + high + further;
      return { x: 0, y, anchor: "middle" as const, box: box(-wide / 2, y - high) };
    };
    const above = uy < -0.3;
    const rows = [stacked(above, 0), stacked(above, 1), stacked(!above, 0), stacked(!above, 1)];
    if (narrow || Math.abs(ux) <= 0.3) return rows;
    // The state mark sits at the lower right of the disc: a name there starts beyond it.
    const x = ux > 0 && uy > 0 ? Math.max(ux * 23, 23) : ux * 23;
    const y = uy * (22 + (Math.abs(uy) * high) / 2) + high / 2;
    return [{ x, y, anchor: ux > 0 ? "start" : "end", box: box(ux > 0 ? x : x - wide, y - high) }, ...rows];
  }
  const overlap = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const nameKey = $derived(JSON.stringify(model.agents.map((item) => [item.node.id, agentName(item), markOf(item) === "attention" ? 0 : stateOf(item.node) === "working" ? 1 : stateOf(item.node) === "busy" ? 2 : gone(item) ? 4 : 3])));
  /** The names there is room for: none covers a node or another name; whoever waits or works comes first. */
  const names = $derived.by(() => {
    const wanted = (JSON.parse(nameKey) as Array<[string, string, number]>).sort((a, b) => a[2] - b[2]);
    const taken: Array<Rect & { id?: string }> = [...layout.nodes.values()].map((n) => ({ id: n.id, left: n.x - RADIUS[n.kind], right: n.x + RADIUS[n.kind], top: n.y - RADIUS[n.kind], bottom: n.y + RADIUS[n.kind] }));
    untrack(() => {
      for (const item of model.communicators) {
        const node = layout.nodes.get(item.node.id);
        const wide = (textWidth(hostName(item)) * ink) / 2;
        if (node) taken.push({ left: node.x - wide, right: node.x + wide, top: node.y + 24, bottom: node.y + 28 + 25 * ink });
      }
    });
    const placed = new Map<string, Place>();
    for (const [id, text] of wanted) {
      const node = layout.nodes.get(id);
      if (!node) continue;
      const free = placesOf(node, text).find(({ box }) => !taken.some((other) => other.id !== id && overlap(other, box)));
      if (!free) continue;
      const { box, ...place } = free;
      taken.push(box);
      placed.set(id, place);
    }
    return placed;
  });

  // ── outlines of groups ──────────────────────────────────────────────────────
  // Measure real SVG labels (including the loaded font), not guessed character
  // widths. Envelopes are calculated at rest, never on each animation frame.
  const settled = $derived([...layout.nodes].every(([id, n]) => shown[id] && Math.hypot(shown[id].x - n.x, shown[id].y - n.y) < .01));
  let fontRevision = $state(0);
  let labelBoxes = $state<Record<string, Rect[]>>({});
  let measuredFor = $state("");
  onMount(() => {
    let alive = true;
    const loaded = () => { if (alive) fontRevision++; };
    void document.fonts.ready.then(loaded);
    document.fonts.addEventListener("loadingdone", loaded);
    return () => { alive = false; document.fonts.removeEventListener("loadingdone", loaded); };
  });
  const labelLayoutKey = $derived(JSON.stringify([structure, fontRevision, ink, narrow, [...names.keys()],
    selectedId, hoverId, focusId, query, nameKey, model.communicators.map(c => [hostName(c), hostLine(c)])]));
  $effect(() => {
    const key = labelLayoutKey, host = surface, ready = settled;
    if (!host || !ready || !clouds.length) return;
    let canceled = false;
    void tick().then(() => {
      if (canceled) return;
      const boxes: Record<string, Rect[]> = {};
      for (const element of host.querySelectorAll<SVGGElement>("[data-node]")) {
        const id = element.dataset.node!, position = layout.nodes.get(id);
        if (!position) continue;
        boxes[id] = [...element.querySelectorAll<SVGTextElement>("text.node-label")].map(text => {
          const b = text.getBBox();
          return { left: position.x + b.x - 2, right: position.x + b.x + b.width + 2,
            top: position.y + b.y - 2, bottom: position.y + b.y + b.height + 2 };
        });
      }
      labelBoxes = boxes;
      measuredFor = key;
    });
    return () => { canceled = true; };
  });
  const cloudNodes = $derived([...layout.nodes.values()].map(n => {
    const r = RADIUS[n.kind] + 8;
    return { id: n.id, x: n.x, y: n.y, obstacles: [
      { left: n.x - r, right: n.x + r, top: n.y - r, bottom: n.y + r }, ...(labelBoxes[n.id] ?? [])] };
  }));
  const cloudGeometryKey = $derived(JSON.stringify([clouds.map(c => [c.id, c.members]), cloudNodes]));
  const envelopes = $derived.by(() => {
    void cloudGeometryKey;
    return untrack(() => new Map(cloudContours(clouds, cloudNodes).map(c => [c.id, c.path])));
  });
  const measured = $derived(settled && measuredFor === labelLayoutKey);

  // ── words ───────────────────────────────────────────────────────────────────
  function describeCommunicator(item: GraphModel["communicators"][number]): string {
    // Starts with the node's visible text, in its order; a host shown by its short name is named in full at the end.
    const shown = hostName(item), full = communicatorLabel(item.node);
    return `Communicator ${shown}, ${hostLine(item)}, ${item.ghost ? "" : `${item.node.health}, `}cxx ${item.node.version}${shown === full ? "" : `, ${full}`}`;
  }
  function describeAgent(item: GraphModel["agents"][number]): string {
    const a = item.node;
    const where =
      a.association.state === "unattributed" ? "communicator not established" : a.association.state === "stale" ? "carried by a communicator, link quiet" : "carried by a communicator";
    return `${a.name}, ${engineLabel(a.engine)} agent, ${item.ghost ? "ended" : (term("agent_state", stateOf(a)) ?? a.presence)}, ${where}${!item.ghost && needsYou(a) ? ", needs you" : ""}`;
  }
  const preview = $derived(dragging ? undefined : [...model.communicators, ...model.agents].find(item => item.node.id === (hoverId ?? focusId) && item.node.id !== selectedId));
  /** The preview card hangs at its node, inside the canvas, on the side with more room. */
  const previewAt = $derived.by(() => {
    if (!preview) return "";
    const node = at(preview.node.id);
    const x = width / 2 + panX + node.x * scale;
    const y = middle + panY + node.y * scale;
    const away = (preview.node.kind === "agent" ? RADIUS.agent : RADIUS.communicator) * scale + 10;
    const left = Math.min(Math.max(x, 140), Math.max(140, width - 140));
    return `left:${left}px;${y > height / 2 ? `bottom:${height - y + away}px` : `top:${y + away}px`}`;
  });
  const quietLinks = $derived(model.communicators.some((item) => nodeState(item.node, item.ghost !== null) !== "live") || model.agents.some((item) => item.node.association.state === "stale"));
  const unknownLinks = $derived(model.agents.some((item) => layout.nodes.get(item.node.id)?.parent === SERVER_ID));
  /** The marks in the picture right now, each with the list's words for the states it stands for (AGT-3). */
  const legend = $derived.by(() => {
    const words = new Map<LegendMark, Set<string>>();
    for (const item of model.agents) {
      const mark = markOf(item) ?? "gone";
      const word = mark === "attention" ? "Needs you" : (term("agent_state", item.ghost ? "ended" : stateOf(item.node)) ?? "Ended");
      words.set(mark, (words.get(mark) ?? new Set()).add(word));
    }
    return (["attention", "working", "on", "waiting", "off", "gone"] as const).flatMap((mark) => (words.has(mark) ? [{ mark, label: [...words.get(mark)!].join(", ") }] : []));
  });
  const outlined = $derived([...new Map(clouds.map((cloud) => [cloud.project, cloud.color]))]);
</script>

<!-- "Needs you": the console's circled exclamation mark, so amber is not the only sign. -->
{#snippet needsMark(r: number)}<circle {r} fill="hsl(var(--attention))" /><path d="M0,-3.6 V0.7 M0,3.4 V3.5" fill="none" stroke="hsl(var(--attention-foreground))" stroke-width="1.9" stroke-linecap="round" />{/snippet}
<!-- The list's marks: working is a dot in a ring, ready the dot alone, asleep a ring, busy or paused a broken one. An agent that has gone keeps its pale logo. -->
{#snippet stateMark(mark: LegendMark)}
  {#if mark === "attention"}{@render needsMark(7.5)}
  {:else if mark === "working"}<circle r="3" fill="hsl(var(--live))" /><circle r="5.6" fill="none" stroke="hsl(var(--live))" stroke-width="1.5" />
  {:else if mark === "on"}<circle r="4.5" fill="hsl(var(--live))" />
  {:else if mark === "gone"}<circle r="6" fill="currentColor" fill-opacity="0.18" /><circle r="2.5" fill="currentColor" fill-opacity="0.45" />
  {:else}<circle r="3.75" fill="none" stroke="hsl(var(--muted-foreground))" stroke-width="1.5" stroke-dasharray={mark === "waiting" ? "2.4 2.3" : undefined} />{/if}
{/snippet}

<div
  bind:this={surface}
  bind:clientWidth={width}
  bind:clientHeight={height}
  class="topology-surface relative h-full w-full touch-none select-none overflow-hidden {dragging ? 'cursor-grabbing' : 'cursor-grab'}"
  role="presentation"
  onkeydown={surfaceKey}
  onpointerdown={pointerDown}
  onpointermove={pointerMove}
  onpointerup={pointerUp}
  onpointercancel={release}
>
  <svg {width} {height} viewBox="0 0 {width} {height}" role="group" aria-label="Connection topology: server, communicators and agents" class="absolute inset-0 block">
    <defs>
      {#each drawn as engine (engine)}
        <mask id="{uid}-{engine}" class="logo" maskUnits="userSpaceOnUse" x="-9" y="-9" width="18" height="18"><image href={LOGOS[engine]} x="-9" y="-9" width="18" height="18" /></mask>
      {/each}
    </defs>
    <g transform="translate({width / 2 + panX} {middle + panY}) scale({scale})">
      <g aria-hidden="true">
        {#each layout.rings as radius (radius)}
          <circle r={radius} fill="none" stroke="hsl(var(--border))" stroke-opacity="0.75" vector-effect="non-scaling-stroke" />
        {/each}
      </g>

      <g pointer-events="none" aria-hidden="true">
        {#if measured}
          {#each clouds as cloud (cloud.id)}
            {@const path = envelopes.get(cloud.id)}
            {#if path}
              <path data-scope={cloud.id} d={path} fill-rule="evenodd" fill={cloud.color} fill-opacity="0.07" stroke={cloud.color} stroke-opacity="0.45" stroke-width="1.25"><title>{cloud.title}</title></path>
            {/if}
          {/each}
        {/if}
      </g>
      <g aria-hidden="true" fill="none" stroke-linecap="round">
        {#each model.communicators as item (item.node.id)}
          {@const placed = layout.nodes.get(item.node.id)}
          {#if placed && shown[item.node.id]}
            {@const state = nodeState(item.node, item.ghost !== null)}
            {@const lit = onPath(item.node.id, SERVER_ID)}
            <path
              d={edgePath(layout.nodes.get(SERVER_ID)!, placed)}
              stroke={state === "closing" ? "hsl(var(--destructive))" : lit ? "hsl(var(--primary))" : "hsl(var(--muted-foreground))"}
              stroke-width={lit ? 2 : 1.5}
              stroke-dasharray={state === "live" || state === "closing" ? undefined : "5 5"}
              opacity={item.strength * edgeStrength(item.node.id, SERVER_ID)}
              vector-effect="non-scaling-stroke"
            />
          {/if}
        {/each}
        {#each model.agents as item (item.node.id)}
          {@const placed = layout.nodes.get(item.node.id)}
          {@const parent = placed?.parent ? layout.nodes.get(placed.parent) : undefined}
          {#if placed && parent && shown[item.node.id]}
            {@const link = item.node.association.state}
            {@const lit = onPath(item.node.id, parent.id)}
            <path
              d={edgePath(parent, placed)}
              stroke={lit ? "hsl(var(--primary))" : "hsl(var(--muted-foreground))"}
              stroke-width={lit ? 2 : 1.25}
              stroke-dasharray={link === "unattributed" || parent.id === SERVER_ID ? "1 6" : link === "stale" ? "5 5" : undefined}
              opacity={item.strength * edgeStrength(item.node.id, parent.id)}
              vector-effect="non-scaling-stroke"
            />
          {/if}
        {/each}
      </g>

      <image href={asset("favicon.svg")} x="-24" y="-24" width="48" height="48" aria-hidden="true" />

      {#each model.communicators as item (item.node.id)}
        {@const id = item.node.id}
        {@const pos = at(id)}
        {@const state = nodeState(item.node, item.ghost !== null)}
        {@const selected = selectedId === id}
        <g
          data-node={id}
          class="node node--communicator"
          class:node--selected={selected}
          class:node--lit={hoverId === id}
          style:transform="translate({pos.x}px, {pos.y}px)"
          style:opacity={dimmed(id, item.node) ? 0.22 : item.strength}
          style:font-size="{12 * ink}px"
          role="button"
          tabindex={id === tabStop ? 0 : -1}
          aria-label={describeCommunicator(item)}
          aria-pressed={selected}
          onclick={() => choose(id, selected)}
          onkeydown={(event) => keydown(event, id)}
          onfocus={() => (focusId = id)}
          onblur={() => (focusId === id ? (focusId = null) : null)}
          onpointerenter={() => (hoverId = id)}
          onpointerleave={() => (hoverId === id ? (hoverId = null) : null)}
        >
          <circle r={hitRadius(30)} class="hit" fill="transparent" />
          <circle r="27" class="halo" />
          <circle r="22" fill="hsl(var(--background))" />
          <circle r="22" class="disc" fill="hsl(var(--secondary))" stroke={state === "closing" ? "hsl(var(--destructive))" : "hsl(var(--muted-foreground))"} stroke-width={state === "live" ? 0 : 1.5} stroke-dasharray={state === "closing" ? undefined : "4 4"} />
          <ServerIcon x={-9} y={-9} size={18} class="text-foreground/75" />
          <text y={27 + 10 * ink} text-anchor="middle" class="node-label node-label--strong">{hostName(item)}</text>{" "}
          <text y={27 + 25 * ink} text-anchor="middle" class="node-label node-label--muted">{hostLine(item)}</text>
        </g>
      {/each}

      {#each model.agents as item (item.node.id)}
        {@const id = item.node.id}
        {@const pos = at(id)}
        {@const selected = selectedId === id}
        {@const pale = gone(item)}
        {@const mark = markOf(item)}
        {@const color = engineColor(item.node.engine)}
        {@const lit = selected || hoverId === id || focusId === id}
        {@const placed = layout.nodes.get(id)}
        {@const place = names.get(id) ?? (placed && (lit || (query.trim() !== "" && matchesQuery(item.node, query))) ? placesOf(placed, agentName(item))[0] : null)}
        <g
          data-node={id}
          class="node node--agent"
          class:node--selected={selected}
          class:node--lit={hoverId === id}
          style:transform="translate({pos.x}px, {pos.y}px)"
          style:opacity={dimmed(id, item.node) ? 0.2 : item.strength}
          style:font-size="{12 * ink}px"
          role="button"
          tabindex={id === tabStop ? 0 : -1}
          aria-label={describeAgent(item)}
          aria-pressed={selected}
          onclick={() => choose(id, selected)}
          onkeydown={(event) => keydown(event, id)}
          onfocus={() => (focusId = id)}
          onblur={() => (focusId === id ? (focusId = null) : null)}
          onpointerenter={() => (hoverId = id)}
          onpointerleave={() => (hoverId === id ? (hoverId = null) : null)}
        >
          <circle r={hitRadius(21)} class="hit" fill="transparent" />
          <circle r="21" class="halo" />
          <circle r="16" fill="hsl(var(--background))" />
          <g opacity={pale ? 0.45 : 1}>
            <circle r="16" class="disc" fill={color} fill-opacity="0.14" />
            {#if isEngine(item.node.engine)}<rect x="-9" y="-9" width="18" height="18" fill={color} mask="url(#{uid}-{item.node.engine})" />{:else}<circle r="4" fill={color} />{/if}
          </g>
          {#if mark}
            <g transform="translate(11.5 11.5)">
              {#if mark === "working"}<circle r="4.5" class="live" fill="hsl(var(--live))" />{/if}
              <circle r={mark === "attention" ? 9 : mark === "working" ? 7.5 : 6.5} fill="hsl(var(--background))" />
              {@render stateMark(mark)}
            </g>
          {/if}
          {#if place}<text x={place.x} y={place.y} text-anchor={place.anchor} class="node-label" class:node-label--muted={pale}>{agentName(item)}</text>{/if}
        </g>
      {/each}
    </g>
  </svg>

  {#if preview}
    <!-- Its words are the node's accessible name already. -->
    <div class="pointer-events-none absolute z-10 w-max max-w-64 -translate-x-1/2 animate-in fade-in-0 rounded-lg bg-popover px-3 py-2 text-body-sm shadow-pop duration-operator" style={previewAt} aria-hidden="true">
      {#if preview.node.kind === "agent"}
        <p class="font-semibold">{preview.node.name}</p>
        <p class="tabular-nums text-muted-foreground">{#if !preview.ghost && needsYou(preview.node)}<span class="font-medium text-warning">Needs you</span>{" · "}{/if}{preview.ghost ? "Ended" : stateText(preview.node)}{" · "}{hostShort(preview.node.host)}</p>
        {#if preview.node.task_title}<p class="mt-1 line-clamp-3">{preview.node.task_title}</p>{/if}
      {:else}
        <p class="break-words font-semibold">{communicatorLabel(preview.node)}</p>
        <p class="text-muted-foreground">{hostLine(preview as GraphModel["communicators"][number])}{" · "}{preview.node.username}{" · cxx "}{preview.node.version}</p>
      {/if}
    </div>
  {/if}

  {#if legend.length || quietLinks || unknownLinks || outlined.length}
    <ul bind:offsetHeight={legendHeight} class="pointer-events-none absolute bottom-3 left-3 flex max-w-[calc(100%-5rem)] flex-wrap gap-x-4 gap-y-1 rounded-md bg-background/85 px-2 py-1 text-caption text-muted-foreground md:left-5" aria-label="Legend">
      {#each legend as entry (entry.mark)}<li class="flex items-center gap-1.5"><svg width="14" height="14" viewBox="-7.5 -7.5 15 15" aria-hidden="true">{@render stateMark(entry.mark)}</svg>{entry.label}</li>{/each}
      {#if quietLinks}<li class="flex items-center gap-1.5"><svg width="22" height="2" aria-hidden="true"><path d="M1,1 H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="5 5" /></svg>Gone quiet</li>{/if}
      {#if unknownLinks}<li class="flex items-center gap-1.5"><svg width="22" height="2" aria-hidden="true"><path d="M1,1 H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="1 5" /></svg>Host unknown</li>{/if}
      {#each outlined as [project, color] (project)}<li class="flex min-w-0 items-center gap-1.5"><span class="h-2.5 w-2.5 shrink-0 rounded-full border" style:border-color={color} style:background="color-mix(in srgb, {color} 15%, transparent)" aria-hidden="true"></span><span class="truncate">{project}</span></li>{/each}
      {#if measured && [...envelopes.values()].some(path => !path)}<li><span role="status">Some groups have no room for an outline.</span></li>{/if}
    </ul>
  {/if}
  <div class="absolute bottom-3 right-3 flex flex-col rounded-lg bg-popover p-0.5 shadow-pop md:right-5" role="group" aria-label="Zoom">
    <button type="button" class="zoom-button" aria-label="Zoom in" title="Zoom in" onpointerdown={(e) => e.stopPropagation()} onclick={() => zoomAround(1.25)}><PlusIcon class="h-4 w-4" /></button>
    <button type="button" class="zoom-button" aria-label="Zoom out" title="Zoom out" onpointerdown={(e) => e.stopPropagation()} onclick={() => zoomAround(0.8)}><MinusIcon class="h-4 w-4" /></button>
    <button type="button" class="zoom-button" aria-label="Fit to view" title="Fit to view" onpointerdown={(e) => e.stopPropagation()} onclick={() => glide(0, 0, 1)}><ScanIcon class="h-4 w-4" /></button>
  </div>
</div>

<style>
  .logo { mask-type: alpha; }
  .node { cursor: pointer; outline: none; transition: opacity 0.3s ease; } /* slop-ok: the :focus-visible halo rule below shows focus */
  .halo { fill: none; stroke: hsl(var(--ring)); stroke-width: 2; opacity: 0; transition: opacity 0.15s ease; }
  .node--lit .halo { opacity: 0.35; }
  .node:focus-visible .halo { opacity: 1; }
  /* What is selected has a rim of its own on the disc; the ring around it stays the keyboard's. */
  .node--selected .disc { stroke: hsl(var(--primary)); stroke-width: 2.5; stroke-dasharray: none; }
  /* geometricPrecision: the same label width at every zoom, so the clouds measured around the labels stay clear of them. */
  /* Labels inherit the app font (Tailwind's font-sans on <html>); their node sets the size, 12 px on screen or more (DESIGN.md VIS-2). */
  .node-label { font-family: inherit; font-size: inherit; font-weight: 500; line-height: 1; fill: hsl(var(--foreground)); text-rendering: geometricPrecision; paint-order: stroke; stroke: hsl(var(--background)); stroke-width: 0.3em; stroke-linejoin: round; pointer-events: none; }
  .node-label--strong { font-weight: 600; }
  .node-label--muted { fill: hsl(var(--muted-foreground)); }
  .zoom-button { display: grid; height: 2rem; width: 2rem; place-items: center; border-radius: 0.375rem; color: hsl(var(--muted-foreground)); transition: color 0.15s ease, background-color 0.15s ease; }
  .zoom-button:hover { background: hsl(var(--secondary)); color: hsl(var(--foreground)); }
  .zoom-button:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 0; }
  .live { transform-box: fill-box; transform-origin: center; opacity: 0; animation: live-ring 3.2s var(--ease) 3; }
  @media (prefers-reduced-motion: reduce) {
    .live { animation: none; opacity: 0; }
    .node, .halo { transition: none; }
  }
</style>
