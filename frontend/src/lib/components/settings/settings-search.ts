/**
 * "Find a setting": every entry of the settings menu, every row inside those pages and every deep
 * link the command palette knows into one of them, matched by its words. The old technical names
 * stay searchable; they are shown nowhere else.
 */
import type { DeepNavEntry } from "#lib/components/command-palette/commands.ts";
import type { SettingsSection } from "#lib/nav.ts";

export interface SettingHit {
  href: string;
  label: string;
  /** Where it lives: "Hosts", "Engines". Absent for a page itself. */
  place?: string;
  description?: string;
  words: string;
}

const pathOf = (href: string) => href.split(/[?#]/)[0]!;

/** `sections` is the settings menu, `deep` the palette's links into pages; only those that lead into a settings page count. */
export function settingHits(sections: readonly SettingsSection[], deep: readonly DeepNavEntry[], enabled: (engine: NonNullable<DeepNavEntry["engine"]>) => boolean): SettingHit[] {
  const entries = sections.flatMap((section) => section.entries);
  const pages = new Map(entries.filter((entry) => entry.item).map((entry) => [entry.href, entry.label]));
  const groups = new Map(entries.filter((entry) => entry.group).map((entry) => [entry.href, entry.label]));
  const hits: SettingHit[] = entries.map((entry) => ({ href: entry.href, label: entry.label, description: entry.description, words: [entry.label, entry.description, ...entry.keywords].join(" ").toLowerCase() }));
  for (const link of deep) {
    if (link.engine && !enabled(link.engine)) continue;
    const place = pages.get(pathOf(link.href)) ?? groups.get(link.href.split("#")[0]!);
    if (!place || !link.href.includes("#")) continue;
    const label = link.label.includes(" / ") ? link.label.slice(link.label.indexOf(" / ") + 3) : link.label;
    const words = [label, place, link.description ?? "", ...(link.keywords ?? [])].join(" ").toLowerCase();
    // A link with its page's own name (`#retention`) is no second result: the page takes its words.
    const own = label === place ? hits.find((hit) => !hit.place && hit.label === place) : undefined;
    if (own) own.words += ` ${words}`;
    else hits.push({ href: link.href, label, place, description: link.description, words });
  }
  return hits;
}

/** Every typed word must occur; a hit whose name starts with the query comes first. */
export function findSettings(hits: readonly SettingHit[], query: string): SettingHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rank = (hit: SettingHit) => {
    const label = hit.label.toLowerCase();
    return label.startsWith(words[0]!) ? 0 : words.every((word) => label.includes(word)) ? 1 : 2;
  };
  return hits.filter((hit) => words.every((word) => hit.words.includes(word))).map((hit, index) => ({ hit, index })).sort((a, b) => rank(a.hit) - rank(b.hit) || a.index - b.index).map(({ hit }) => hit);
}
