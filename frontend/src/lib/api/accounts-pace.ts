/**
 * Wire types of `GET /admin/accounts/pace` and `GET /admin/accounts/pace/chart`, taken from the
 * API's import-free contract (`api/src/contracts/quota-pace.ts`; `import type`, erased from the
 * bundle), so a renamed or removed server field fails svelte-check. The console's names stay.
 * Types only: the console formats and scales these numbers, it never paces.
 */
import type * as Wire from "../../../../api/src/contracts/quota-pace.ts";

export type PaceVerdict = Wire.PaceVerdict;
export type PaceFreshness = Wire.PaceFreshness;
export type PaceReason = Wire.PaceReason;
export type PaceExclusion = Wire.PaceExclusion;
export type PaceDemandBasis = Wire.DemandBasis;

/** One quota window of one account against linear pace. */
export type PaceWindow = Wire.WindowPace;
/** One counted account; `mark_text` is the server caption and may be empty. */
export type PaceAccount = Wire.PaceAccount;
/** One engine's pace, without its chart; `banked` only for Claude with a banked reset. */
export type EnginePace = Wire.EnginePaceView;
/** Engines switched off fleet-wide, or without an account, are omitted. */
export type QuotaPaceResponse = Wire.QuotaPaceResponse;

/**
 * Every chart series is a polyline in used percent of the long window: linear between points,
 * a reset as two points at the same instant. The console scales it; it never paces.
 */
export type PaceChartPoint = Wire.ChartPoint;
export type PaceChartReset = Wire.ChartReset;
export type PaceChartAccount = Wire.ChartAccount;
export type PaceChartSummaryPart = Wire.ChartSummaryPart;
export type PaceChart = Wire.PaceChart;
export type QuotaPaceChartResponse = Wire.QuotaPaceChartResponse;
