/**
 * Display helpers for the quota pace chart (`GET /admin/accounts/pace/chart`). Import-free at
 * runtime so `node --test` can load it. Everything here scales the server's polylines onto the
 * plot, places labels and reads values back for the hover and the table; the measured lines, the
 * forecast, the average and every reset level are the server's.
 */
import type { PaceChart, PaceChartAccount, PaceChartPoint, PaceChartReset } from "../../api/accounts-pace";

const HOUR = 3_600_000;
const ms = (iso: string) => Date.parse(iso);

export interface ChartFrame {
  width: number;
  height: number;
  /** Plot box. */
  left: number;
  top: number;
  plotWidth: number;
  plotHeight: number;
  from: number;
  until: number;
  now: number;
  compact: boolean;
  x(t: number): number;
  y(used: number): number;
  /** The instant under a horizontal position, clamped to the chart. */
  timeAt(px: number): number;
}

/** Below this container width the chart is compact: weekdays only, a lower plot, the readout under it. */
export const COMPACT_WIDTH = 640;

/** The two text lines above the plot: "measured · Now · forecast", then the names of the resets. */
export const HEADER = { now: 11, resets: 29, height: 38 } as const;

/** Without stored history (Grok, Kimi) the past side is only this long: there is nothing to draw further back. */
export const NO_HISTORY_PAST_MS = 24 * HOUR;

/**
 * The plot box for a container `width`: a left gutter for the percent axis, the header above it and
 * a band for the day ticks below, all inside the returned `height`. An engine without history starts
 * the time axis a day before now instead of seven.
 */
export function chartFrame(chart: Pick<PaceChart, "from" | "until" | "computed_at"> & { history?: boolean }, width: number): ChartFrame {
  const compact = width < COMPACT_WIDTH;
  const left = 40;
  const right = 6;
  const top = HEADER.height;
  const plotHeight = compact ? 160 : 200;
  const bottom = 24;
  const plotWidth = Math.max(40, width - left - right);
  const now = ms(chart.computed_at);
  const from = chart.history === false ? Math.max(ms(chart.from), now - NO_HISTORY_PAST_MS) : ms(chart.from);
  const until = ms(chart.until);
  const span = Math.max(1, until - from);
  return {
    width,
    height: top + plotHeight + bottom,
    left,
    top,
    plotWidth,
    plotHeight,
    from,
    until,
    now,
    compact,
    x: (t) => left + ((Math.min(until, Math.max(from, t)) - from) / span) * plotWidth,
    y: (used) => top + (1 - Math.min(100, Math.max(0, used)) / 100) * plotHeight,
    timeAt: (px) => from + (Math.min(plotWidth, Math.max(0, px - left)) / plotWidth) * span,
  };
}

/**
 * A sparkline's frame (the Overview's small pace picture): the same time span as the chart (an
 * engine without history a day back), no gutters, `pad` pixels of air so a line at 0 or 100% stays
 * inside. It reuses `linePaths` and the chart's clamping, so both pictures agree.
 */
export function sparkFrame(chart: Pick<PaceChart, "from" | "until" | "computed_at"> & { history?: boolean }, width: number, height: number, pad = 2): Pick<ChartFrame, "x" | "y" | "now" | "from" | "until"> {
  const now = ms(chart.computed_at);
  const from = chart.history === false ? Math.max(ms(chart.from), now - NO_HISTORY_PAST_MS) : ms(chart.from);
  const until = ms(chart.until);
  const span = Math.max(1, until - from);
  const w = Math.max(1, width - 2 * pad);
  const h = Math.max(1, height - 2 * pad);
  return {
    now,
    from,
    until,
    x: (t) => pad + ((Math.min(until, Math.max(from, t)) - from) / span) * w,
    y: (used) => pad + (1 - Math.min(100, Math.max(0, used)) / 100) * h,
  };
}

/**
 * SVG path data for a polyline, split where the stretch changes between read and not read, so
 * each part can be drawn solid or dotted. A reset (two points at one instant) is drawn solid.
 */
export function linePaths(points: readonly PaceChartPoint[], frame: Pick<ChartFrame, "x" | "y">): Array<{ d: string; unobserved: boolean }> {
  const out: Array<{ d: string; unobserved: boolean }> = [];
  if (!points.length) return out;
  const xy = (p: PaceChartPoint) => `${frame.x(ms(p.at)).toFixed(1)} ${frame.y(p.used).toFixed(1)}`;
  if (points.length === 1) return [{ d: `M${xy(points[0]!)}`, unobserved: false }];
  let current: { d: string; unobserved: boolean } | null = null;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const unobserved = Boolean(b.unobserved) && a.at !== b.at;
    if (!current || current.unobserved !== unobserved) {
      current = { d: `M${xy(a)}`, unobserved };
      out.push(current);
    }
    current.d += ` L${xy(b)}`;
  }
  return out;
}

/** Value of a polyline at `t` (after a reset at exactly `t`), or null outside it. */
export function valueAt(points: readonly PaceChartPoint[], t: number): number | null {
  if (!points.length || t < ms(points[0]!.at) - 1 || t > ms(points[points.length - 1]!.at) + 1) return null;
  let hit: number | null = null;
  for (let i = 0; i < points.length; i++) {
    const at = ms(points[i]!.at);
    if (Math.abs(at - t) <= 1) hit = points[i]!.used;
    else if (at > t) {
      if (hit !== null) return hit;
      const a = points[i - 1]!;
      const ta = ms(a.at);
      return a.used + ((points[i]!.used - a.used) * (t - ta)) / (at - ta);
    }
  }
  return hit;
}

/** Days between labelled ticks: few enough that the day labels ("Wed 25", compact "Wed") keep air between them. */
export function dayStep(frame: Pick<ChartFrame, "plotWidth" | "from" | "until" | "compact">): number {
  const perDay = frame.plotWidth / Math.max(1, (frame.until - frame.from) / (24 * HOUR));
  const label = frame.compact ? textWidth("Wed") + 14 : textWidth("Wed 25") + 44;
  return Math.max(1, Math.ceil(label / Math.max(1, perDay)));
}

/** Local midnights inside the chart, every `step` days. */
export function dayTicks(from: number, until: number, step = 1): number[] {
  const ticks: number[] = [];
  const d = new Date(from);
  d.setHours(24, 0, 0, 0);
  for (let i = 0; d.getTime() <= until && i < 60; i++) {
    if (i % step === 0) ticks.push(d.getTime());
    d.setDate(d.getDate() + 1);
  }
  return ticks;
}

export const usedText = (reset: Pick<PaceChartReset, "used_percent" | "lower_bound">): string =>
  reset.used_percent === null ? "" : `${reset.lower_bound ? "≥" : ""}${Math.round(reset.used_percent)}%`;

/** "60% went unused", "5% will go unused", or "" when nothing is left to lose at the reset. */
function lossText(reset: Pick<PaceChartReset, "expiring_points" | "when">): string {
  const lost = Math.round(reset.expiring_points ?? 0);
  return lost < 1 ? "" : `${lost}% ${reset.when === "past" ? "went" : "will go"} unused`;
}

/** "Cod 95% · 5% will go unused", "Private 40% · 60% went unused", "Bay reset": a reset in the readout. */
export function resetText(account: Pick<PaceChartAccount, "label">, reset: PaceChartReset): string {
  if (reset.used_percent === null) return `${account.label} reset`;
  return [`${account.label} ${usedText(reset)}`, lossText(reset)].filter(Boolean).join(" · ");
}

/** Rough text width at the 12 px caption size; labels are placed conservatively from it. */
export const textWidth = (text: string): number => text.length * 6.8;

/** Half the width a reset's mark keeps free of text. */
const MARK = 6;

export interface ResetMark {
  account_id: number;
  slot: number;
  at: number;
  x: number;
  when: "past" | "future";
  name: string;
  /** Where the name stands beside the mark; null when there is no room (the readout and the table still have it). */
  label: "after" | "before" | null;
  reset: PaceChartReset;
}

/** The horizontal span a mark's name covers. */
export function labelSpan(mark: Pick<ResetMark, "x" | "name">, side: "after" | "before"): [number, number] {
  const width = textWidth(mark.name);
  return side === "after" ? [mark.x + MARK + 2, mark.x + MARK + 2 + width] : [mark.x - MARK - 2 - width, mark.x - MARK - 2];
}

/**
 * Every reset inside the chart as a small mark on one line above the plot, named where there is room:
 * a name never touches another name, another mark or the "Now" line, so a past reset never takes the
 * room of a coming one. First come the reset that ends the first empty span (the summary names it),
 * then those where points expire, the largest loss first. The readout and the table carry every level.
 */
export function resetMarks(chart: PaceChart, frame: Pick<ChartFrame, "x" | "left" | "plotWidth" | "from" | "until" | "now">): ResetMark[] {
  const marks: ResetMark[] = chart.accounts
    .flatMap((account) => account.resets.map((reset) => ({ account_id: account.account_id, slot: account.slot, at: ms(reset.at), x: frame.x(ms(reset.at)), when: reset.when, name: account.label, label: null, reset })))
    .filter((mark) => mark.at >= frame.from && mark.at <= frame.until)
    .sort((a, b) => a.at - b.at || a.slot - b.slot);
  const firstDryEnd = chart.dry[0] ? ms(chart.dry[0].until) : null;
  const loss = (mark: ResetMark) => mark.reset.expiring_points ?? 0;
  const rank = (mark: ResetMark) => (firstDryEnd !== null && Math.abs(mark.at - firstDryEnd) <= 60_000 ? 0 : loss(mark) >= 1 ? 1 : 2);
  const now = frame.x(frame.now);
  const taken: Array<[number, number]> = [[now, now]];
  const free = (mark: ResetMark, [start, end]: [number, number]) =>
    start >= frame.left && end <= frame.left + frame.plotWidth &&
    taken.every(([from, until]) => end < from - 4 || start > until + 4) &&
    marks.every((other) => other === mark || end < other.x - MARK || start > other.x + MARK);
  for (const mark of [...marks].sort((a, b) => rank(a) - rank(b) || loss(b) - loss(a) || a.at - b.at || a.slot - b.slot))
    for (const side of ["after", "before"] as const) {
      const span = labelSpan(mark, side);
      if (!free(mark, span)) continue;
      mark.label = side;
      taken.push(span);
      break;
    }
  return marks;
}

export interface HeaderWord {
  key: "now" | "empty" | "loss" | "side";
  text: string;
  x: number;
  anchor: "start" | "middle" | "end";
}

/** The horizontal span a word of the header covers. */
export function wordSpan({ text, x, anchor }: Pick<HeaderWord, "text" | "x" | "anchor">): [number, number] {
  const width = textWidth(text);
  const start = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
  return [start, start + width];
}

/**
 * The words on the line over the resets, none touching another: "Now", "Full" over every span
 * without quota, the level and the largest coming loss over its reset, and "measured" and "forecast"
 * beside "Now" where they fit.
 */
export function headerWords(chart: PaceChart, frame: ChartFrame, marks: readonly ResetMark[]): HeaderWord[] {
  const [left, right] = [frame.left, frame.left + frame.plotWidth];
  const words: HeaderWord[] = [];
  const place = (key: HeaderWord["key"], x: number, anchor: HeaderWord["anchor"], texts: string[]): void => {
    for (const text of texts) {
      const [start, end] = wordSpan({ text, x, anchor });
      // A word over its place slides back into the plot; one beside "Now" only stands where it belongs.
      const shift = key === "side" ? 0 : Math.max(0, left - start) - Math.max(0, end - right);
      const [from, until] = [start + shift, end + shift];
      if (from < left || until > right + 0.01 || words.some((word) => { const [a, b] = wordSpan(word); return from < b + 8 && until > a - 8; })) continue;
      words.push({ key, text, x: x + shift, anchor });
      return;
    }
  };
  const now = frame.x(frame.now);
  place("now", now, "middle", ["Now"]);
  for (const span of drySpans(chart, frame)) place("empty", span.x + span.width / 2, "middle", ["Full"]);
  const loss = marks.filter((mark) => mark.when === "future" && lossText(mark.reset)).sort((a, b) => b.reset.expiring_points! - a.reset.expiring_points!)[0];
  if (loss) {
    const lost = lossText(loss.reset);
    const level = [usedText(loss.reset), lost].filter(Boolean).join(" · ");
    // Its name stands beside the mark below; where it found no room there, it leads here.
    place("loss", loss.x, "middle", loss.label ? [level, lost] : [`${loss.name} ${level}`, `${loss.name}: ${lost}`, `${loss.name}: ${lost.replace(" will go", "")}`, lost]);
  }
  if (chart.history) place("side", now - 20, "end", ["measured"]);
  // Without a usage rate the server draws no forecast.
  if (chart.demand_per_hour !== null) place("side", now + 20, "start", ["forecast"]);
  return words;
}

export interface ReadoutRow {
  key: string;
  label: string;
  slot: number | null;
  value: number | null;
}

/** What the hover and keyboard readout show at `t`: every line's value, ahead of now from the forecast. */
export function readout(chart: PaceChart, t: number): { at: number; forecast: boolean; empty: boolean; rows: ReadoutRow[]; resets: Array<{ label: string; text: string }> } {
  const now = ms(chart.computed_at);
  const ahead = t > now + 60_000;
  const rows: ReadoutRow[] = [];
  const avg = ahead ? chart.average.forecast : chart.average.measured;
  if (chart.average.counted > 1) rows.push({ key: "average", label: "Average", slot: null, value: valueAt(avg, t) });
  for (const account of chart.accounts) {
    const line = ahead ? account.forecast : account.measured;
    if (ahead && !account.counted) continue;
    rows.push({ key: String(account.account_id), label: account.label, slot: account.slot, value: valueAt(line, t) });
  }
  const near = 3 * HOUR;
  const resets = chart.accounts.flatMap((account) =>
    account.resets.filter((r) => Math.abs(ms(r.at) - t) <= near).map((r) => ({ label: account.label, text: resetText(account, r) })),
  );
  const empty = chart.dry.some((d) => t >= ms(d.from) && t <= ms(d.until));
  return { at: t, forecast: ahead, empty, rows, resets };
}

/** The chart with its accounts in the order of the list above it, so both name them alike; one that list does not hold goes last. */
export function inListOrder(chart: PaceChart, ids: readonly number[]): PaceChart {
  const place = (account: PaceChartAccount) => (ids.includes(account.account_id) ? ids.indexOf(account.account_id) : ids.length);
  return { ...chart, accounts: [...chart.accounts].sort((a, b) => place(a) - place(b)) };
}

/** The newest measured value of an account, for the legend; null without a reading. */
export function currentValue(account: Pick<PaceChartAccount, "measured" | "forecast">): number | null {
  const last = account.measured[account.measured.length - 1];
  return last ? last.used : account.forecast[0]?.used ?? null;
}

export interface ResetRow {
  key: string;
  label: string;
  at: string;
  when: "past" | "future";
  used: string;
  expiring: string;
  note: string;
}

/** The table view of every reset, in time order. Unknown stays "—", never 0. */
export function resetRows(chart: PaceChart): ResetRow[] {
  return chart.accounts
    .flatMap((account) =>
      account.resets.map((r) => ({
        key: `${account.account_id}-${r.at}`,
        label: account.label,
        at: r.at,
        when: r.when,
        used: r.used_percent === null ? "—" : usedText(r),
        expiring: r.expiring_points === null ? "—" : `${Math.round(r.expiring_points)}%`,
        note:
          r.when === "future"
            ? r.used_percent === null ? "No forecast without a usage rate" : "Forecast at the current pace"
            : r.used_percent === null
              ? "Not read in that window"
              : [r.lower_bound ? "Last reading before the reset" : "Read at the reset", r.assumed ? "not read since" : ""].filter(Boolean).join("; "),
      })),
    )
    .sort((a, b) => a.at.localeCompare(b.at) || a.label.localeCompare(b.label));
}

/** True when there is any line to draw at all. */
export const chartHasLines = (chart: PaceChart): boolean =>
  chart.accounts.some((a) => a.measured.length > 0 || a.forecast.length > 0);

/** Grid lines of the percent axis; the routing target gets its own line when below 100. */
export const PERCENT_TICKS = [0, 50, 100] as const;

/** Narrowest drawn empty span, so a short one still shows at phone width. */
export const MIN_DRY_WIDTH = 8;

/** Spans of the forecast where no counted account has quota left, clipped to the chart; a short one is widened around its middle. */
export function drySpans(chart: PaceChart, frame: Pick<ChartFrame, "x">): Array<{ x: number; width: number; from: string; until: string; beyond_horizon: boolean }> {
  return chart.dry.map((d) => {
    const start = frame.x(ms(d.from));
    const width = frame.x(ms(d.until)) - start;
    const x = width < MIN_DRY_WIDTH ? start - (MIN_DRY_WIDTH - width) / 2 : start;
    return { x, width: Math.max(MIN_DRY_WIDTH, width), from: d.from, until: d.until, beyond_horizon: d.beyond_horizon };
  });
}

/** True when some measured stretch has no reading in it, so the key explains the dotted stroke. */
export const chartHasUnobserved = (chart: PaceChart): boolean =>
  chart.accounts.some((a) => a.measured.some((p) => p.unobserved)) || chart.average.measured.some((p) => p.unobserved);
