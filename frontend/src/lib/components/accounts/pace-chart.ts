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

/** Height of one row of reset labels above the plot. */
export const LABEL_ROW = 14;
/** Below this container width the chart is compact: no end labels, fewer ticks, short reset labels. */
export const COMPACT_WIDTH = 640;

/** Without stored history (Grok, Kimi) the past side is only this long: there is nothing to draw further back. */
export const NO_HISTORY_PAST_MS = 24 * HOUR;

/**
 * The plot box for a container `width`: a left gutter for the percent axis, a right gutter for
 * the line names (not when compact), a header for "Now" and `labelRows` rows of reset labels, and
 * a bottom band for the day ticks, all inside the returned `height`. An engine without history
 * starts the time axis a day before now instead of seven.
 */
export function chartFrame(chart: Pick<PaceChart, "from" | "until" | "computed_at"> & { history?: boolean }, width: number, labelRows: number): ChartFrame {
  const compact = width < COMPACT_WIDTH;
  const left = compact ? 36 : 44;
  const right = compact ? 8 : 84;
  const top = 18 + labelRows * LABEL_ROW;
  const plotHeight = compact ? 170 : 210;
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
 * engine without history a day back), no gutters, `pad` pixels of air so a line at 0 or 100 % stays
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

/**
 * Days between labelled ticks so the day labels ("Wed 25", compact "Wed") never touch: the
 * smallest step whose spacing fits the widest label plus a gap.
 */
export function dayStep(frame: Pick<ChartFrame, "plotWidth" | "from" | "until" | "compact">): number {
  const perDay = frame.plotWidth / Math.max(1, (frame.until - frame.from) / (24 * HOUR));
  const label = textWidth(frame.compact ? "Wed" : "Wed 25") + 14;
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
  reset.used_percent === null ? "" : `${reset.lower_bound ? "≥" : ""}${Math.round(reset.used_percent)} %`;

/** "Cod 95 % · 5 expire", "Private 40 % · 60 expired", "Bay reset"; just the name when compact. */
export function resetText(account: Pick<PaceChartAccount, "label">, reset: PaceChartReset, compact = false): string {
  if (compact) return account.label;
  if (reset.used_percent === null) return `${account.label} reset`;
  const expiring = reset.expiring_points === null ? 0 : Math.round(reset.expiring_points);
  const tail = expiring >= 1 ? ` · ${expiring} ${reset.when === "past" ? "expired" : "expire"}` : "";
  return `${account.label} ${usedText(reset)}${tail}`;
}

export interface ResetMark {
  account_id: number;
  slot: number;
  at: number;
  x: number;
  when: "past" | "future";
  text: string;
  /** Label row above the plot, or null when there is no room (the table and hover still carry it). */
  row: number | null;
  /** Label runs left from the line instead of right (near the right edge). */
  anchorEnd: boolean;
  reset: PaceChartReset;
}

/** The "Empty" label of an empty span, placed in the label rows like a reset (null: no room). */
export interface EmptyMark {
  from: string;
  x: number;
  row: number | null;
  anchorEnd: boolean;
}

/** Rough text width at the 12 px caption size; labels are placed conservatively from it. */
export const textWidth = (text: string): number => text.length * 6.8;

/**
 * Every reset inside the chart as a vertical mark, with its label in the first free row. A mark's
 * stem runs from its label row down to the plot, so no label is placed across another mark's stem
 * and no stem across another label. Each row is tried with the label right of its stem, then left
 * of it, then (if it still fits nowhere) with the account name only; a label that fits nowhere is
 * left out of the plot (the table and the hover still carry it). At most `maxRows` rows. Labels
 * are placed by importance, so a crowded chart drops the least useful first: the reset that ends
 * the first empty span (the one the summary names), "Empty", a coming reset where points expire,
 * other coming resets, then past ones.
 */
export function resetMarks(chart: PaceChart, frame: Pick<ChartFrame, "x" | "left" | "plotWidth" | "compact" | "from" | "until">, maxRows = frame.compact ? 2 : 3): { marks: ResetMark[]; empties: EmptyMark[]; rows: number } {
  const marks: ResetMark[] = [];
  const names = new Map<ResetMark, string>();
  for (const account of chart.accounts)
    for (const reset of account.resets) {
      const at = ms(reset.at);
      if (at < frame.from || at > frame.until) continue;
      const mark: ResetMark = { account_id: account.account_id, slot: account.slot, at, x: frame.x(at), when: reset.when, text: resetText(account, reset, frame.compact), row: null, anchorEnd: false, reset };
      marks.push(mark);
      names.set(mark, account.label);
    }
  marks.sort((a, b) => a.at - b.at || a.slot - b.slot);
  const firstDryEnd = chart.dry[0] ? ms(chart.dry[0].until) : null;
  const named = (m: ResetMark) => m.when === "future" && firstDryEnd !== null && Math.abs(m.at - firstDryEnd) <= 60_000;
  const rank = (m: ResetMark) => (m.when === "past" ? 4 : named(m) ? 0 : (m.reset.expiring_points ?? 0) >= 1 ? 2 : 3);
  const left = frame.left - 4;
  const right = frame.left + frame.plotWidth + 4;
  const placed: Array<{ row: number; x: number; start: number; end: number }> = [];
  const fits = (row: number, x: number, start: number, end: number) =>
    start >= left && end <= right &&
    placed.every((p) =>
      p.row === row ? end < p.start - 6 || start > p.end + 6
      : p.row < row ? p.x < start - 3 || p.x > end + 3
      : x < p.start - 3 || x > p.end + 3,
    );
  /** The first row and side where one of `texts` fits beside other labels and clear of every stem. */
  const place = (x: number, texts: readonly string[]): { row: number | null; anchorEnd: boolean; text: string } => {
    for (const text of texts) {
      const width = textWidth(text) + 12;
      for (let row = 0; row < maxRows; row++)
        for (const anchorEnd of [false, true]) {
          const start = anchorEnd ? x - width : x;
          const end = anchorEnd ? x : x + width;
          if (fits(row, x, start, end)) {
            placed.push({ row, x, start, end });
            return { row, anchorEnd, text };
          }
        }
    }
    return { row: null, anchorEnd: false, text: texts[0]! };
  };
  const placeMark = (mark: ResetMark) => {
    const name = names.get(mark)!;
    Object.assign(mark, place(mark.x, mark.text === name ? [name] : [mark.text, name]));
  };
  // Within a rank the larger loss first, so the reset that wastes most keeps its level and "N expire".
  const loss = (m: ResetMark) => m.reset.expiring_points ?? 0;
  const ordered = [...marks].sort((a, b) => rank(a) - rank(b) || loss(b) - loss(a) || a.at - b.at || a.slot - b.slot);
  // The named reset first, then "Empty" over each empty span (the state the panel warns about), then the rest.
  for (const mark of ordered) if (rank(mark) === 0) placeMark(mark);
  const empties: EmptyMark[] = [];
  for (const d of chart.dry) {
    const from = ms(d.from);
    if (from > frame.until) continue;
    const x = frame.x(from);
    const { row, anchorEnd } = place(x, ["Empty"]);
    empties.push({ from: d.from, x, row, anchorEnd });
  }
  for (const mark of ordered) if (rank(mark) !== 0) placeMark(mark);
  return { marks, empties, rows: Math.max(0, ...[...marks, ...empties].map((m) => (m.row === null ? 0 : m.row + 1))) };
}

export interface EndLabel {
  key: string;
  text: string;
  slot: number | null;
  /** Where the line ends and where its name sits (moved apart when names would overlap). */
  lineY: number;
  y: number;
}

/**
 * Names at the right end of the forecast, kept at least 13 px apart; a moved name gets a short
 * leader to its line. None when compact or without a forecast: the legend names the lines.
 */
export function endLabels(chart: PaceChart, frame: Pick<ChartFrame, "y" | "compact">): EndLabel[] {
  if (frame.compact) return [];
  const labels: EndLabel[] = [];
  for (const account of chart.accounts) {
    const last = account.forecast[account.forecast.length - 1];
    if (account.counted && last) labels.push({ key: String(account.account_id), text: account.label, slot: account.slot, lineY: frame.y(last.used), y: 0 });
  }
  const avg = chart.average.forecast[chart.average.forecast.length - 1];
  if (avg && labels.length > 1) labels.push({ key: "average", text: "Average", slot: null, lineY: frame.y(avg.used), y: 0 });
  labels.sort((a, b) => a.lineY - b.lineY);
  const GAP = 13;
  for (let i = 0; i < labels.length; i++) labels[i]!.y = i === 0 ? labels[i]!.lineY : Math.max(labels[i]!.lineY, labels[i - 1]!.y + GAP);
  // Pull the stack back up if it ran past the line ends' span.
  const overflow = labels.length ? labels[labels.length - 1]!.y - Math.max(labels[labels.length - 1]!.lineY, frame.y(0)) : 0;
  if (overflow > 0) {
    for (let i = labels.length - 1; i >= 0; i--) {
      const limit = i === labels.length - 1 ? labels[i]!.y - overflow : Math.min(labels[i]!.y, labels[i + 1]!.y - GAP);
      labels[i]!.y = limit;
    }
  }
  return labels;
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
        expiring: r.expiring_points === null ? "—" : `${Math.round(r.expiring_points)}`,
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
export const PERCENT_TICKS = [0, 25, 50, 75, 100] as const;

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
