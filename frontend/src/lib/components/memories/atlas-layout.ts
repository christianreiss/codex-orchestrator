/**
 * Where everything on the memory map stands. A memory belongs to exactly one owner, so owners are
 * regions with their memories inside, newest first; the optional layers stand beside them and are
 * joined by lines: who wrote what on the left, tags on the right.
 */
import type { MemoryGraphEdge, MemoryGraphNode, MemoryScope } from "#lib/api/memories.ts";
import { memoryReach } from "./atlas-types.ts";

const CARD = { width: 224, height: 56, gap: 12 };
const REGION = { pad: 16, head: 48, gap: 28 };
const PILL = { width: 176, height: 32, gap: 14, distance: 140 };
const SCOPE_ORDER: MemoryScope[] = ["shared", "project", "host"];

export type Box = { x: number; y: number; width: number; height: number };
export type AtlasRegion = Box & { id: string; scope: MemoryScope; label: string; count: number };
export type AtlasPlace = Box & { node: MemoryGraphNode };

/** Puts each box as high as it fits and then as far left as it can, inside `width`. */
function pack<T extends { width: number; height: number }>(sizes: T[], width: number): Array<T & Box> {
  const placed: Array<T & Box> = [];
  for (const size of sizes) {
    let best = { x: 0, y: Number.POSITIVE_INFINITY };
    for (const x of [0, ...placed.map((box) => box.x + box.width + REGION.gap)]) {
      if (x > 0 && x + size.width > width) continue;
      const y = placed.reduce((low, box) => (box.x < x + size.width + REGION.gap && x < box.x + box.width + REGION.gap ? Math.max(low, box.y + box.height + REGION.gap) : low), 0);
      if (y < best.y || (y === best.y && x < best.x)) best = { x, y };
    }
    placed.push({ ...size, ...best });
  }
  return placed;
}

/** A column of pills beside the regions, each near the memories it is joined to; `side` -1 is left, 1 right. */
function column(pills: MemoryGraphNode[], edges: MemoryGraphEdge[], cards: Map<string, AtlasPlace>, map: { width: number; height: number }, side: -1 | 1): AtlasPlace[] {
  const middle = (pill: MemoryGraphNode) => {
    const ys = edges.filter((edge) => edge.target === pill.id).map((edge) => cards.get(edge.source)?.y ?? 0);
    return ys.reduce((sum, y) => sum + y, 0) / Math.max(1, ys.length);
  };
  // Two even columns rather than a full one with a single pill beside it.
  const most = Math.max(12, Math.floor(map.height / (PILL.height + PILL.gap)));
  const rows = Math.ceil(pills.length / Math.ceil(pills.length / most));
  return pills
    .map((node) => ({ node, at: middle(node) }))
    .sort((a, b) => a.at - b.at || a.node.id.localeCompare(b.node.id))
    .map(({ node }, index) => {
      const inColumn = Math.min(rows, pills.length - Math.floor(index / rows) * rows);
      const step = Math.min(PILL.height + PILL.gap * 3, Math.max(PILL.height + PILL.gap, map.height / inColumn));
      const away = PILL.distance + Math.floor(index / rows) * (PILL.width + PILL.gap);
      return {
        node, width: PILL.width, height: PILL.height,
        x: side === 1 ? map.width + away : -away - PILL.width,
        y: map.height / 2 + ((index % rows) - (inColumn - 1) / 2) * step - PILL.height / 2,
      };
    });
}

export function layoutAtlas(memories: MemoryGraphNode[], authors: MemoryGraphNode[], tags: MemoryGraphNode[], edges: MemoryGraphEdge[]): { regions: AtlasRegion[]; places: AtlasPlace[] } {
  const owners = new Map<string, MemoryGraphNode[]>();
  for (const memory of memories) {
    const id = `${memory.scope ?? "shared"}:${memoryReach(memory)}`;
    owners.set(id, [...(owners.get(id) ?? []), memory]);
  }
  const sizes = [...owners]
    .map(([id, members]) => {
      const columns = Math.max(1, Math.round(Math.sqrt(members.length * 0.55)));
      const rows = Math.ceil(members.length / columns);
      return {
        id, members, columns, scope: members[0]!.scope ?? "shared",
        width: REGION.pad * 2 + columns * CARD.width + (columns - 1) * CARD.gap,
        height: REGION.head + REGION.pad + rows * CARD.height + (rows - 1) * CARD.gap,
      };
    })
    .sort((a, b) => SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope) || b.members.length - a.members.length || a.id.localeCompare(b.id));
  const area = sizes.reduce((sum, size) => sum + (size.width + REGION.gap) * (size.height + REGION.gap), 0);
  const regions = pack(sizes, Math.max(...sizes.map((size) => size.width), Math.sqrt(area * 2.1)));

  const cards = new Map<string, AtlasPlace>();
  for (const region of regions) {
    region.members.forEach((node, index) => cards.set(node.id, {
      node, width: CARD.width, height: CARD.height,
      x: region.x + REGION.pad + (index % region.columns) * (CARD.width + CARD.gap),
      y: region.y + REGION.head + Math.floor(index / region.columns) * (CARD.height + CARD.gap),
    }));
  }
  const map = { width: Math.max(0, ...regions.map((box) => box.x + box.width)), height: Math.max(0, ...regions.map((box) => box.y + box.height)) };
  return {
    regions: regions.map(({ id, scope, members, x, y, width, height }) => ({ id: `region:${id}`, scope, label: memoryReach(members[0]!), count: members.length, x, y, width, height })),
    places: [...cards.values(), ...column(authors, edges, cards, map, -1), ...column(tags, edges, cards, map, 1)],
  };
}
