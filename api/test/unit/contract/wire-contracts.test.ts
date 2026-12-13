/**
 * The import-free wire contracts in `src/contracts/` (see each file's header).
 *
 * The console imports these files with `import type`. A type checker follows a file's own
 * imports, and the console's CI job does not install the API tree, so one import here would
 * break `svelte-check` there: the first test keeps them import-free.
 *
 * The type assertions below are checked by `tsc --noEmit` (this file is in the API program):
 * each contract type must be identical to the type the server builds the answer from.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Engine } from '../../../src/util/engine.js';
import type * as Pace from '../../../src/contracts/quota-pace.js';
import type * as Hosts from '../../../src/contracts/hosts.js';
import type * as Server from '../../../src/services/quota-pace.js';
import type * as Chart from '../../../src/services/quota-pace/chart.js';
import type * as Advice from '../../../src/services/banked-resets/advice.js';
import type * as Banked from '../../../src/services/banked-resets/pace.js';
import type * as Readiness from '../../../src/services/host-engine-readiness.js';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type PaceContractMatchesServer = [
  Assert<Equals<Pace.EnginePace['engine'], Engine>>,
  Assert<Equals<Pace.PaceVerdict, Server.PaceVerdict>>,
  Assert<Equals<Pace.PaceFreshness, Server.PaceFreshness>>,
  Assert<Equals<Pace.PaceMark, Server.PaceMark>>,
  Assert<Equals<Pace.WindowRateBasis, Server.WindowRateBasis>>,
  Assert<Equals<Pace.DemandBasis, Server.DemandBasis>>,
  Assert<Equals<Pace.PaceReason, Server.PaceReason>>,
  Assert<Equals<Pace.PaceExclusion, Server.PaceExclusion>>,
  Assert<Equals<Pace.WindowPace, Server.WindowPace>>,
  Assert<Equals<Pace.PaceAccount, Server.PaceAccount>>,
  Assert<Equals<Pace.PaceBand, Server.PaceBand>>,
  Assert<Equals<Pace.PaceText, Server.PaceText>>,
  Assert<Equals<Pace.EnginePace, Server.EnginePace>>,
  Assert<Equals<Pace.ChartPoint, Chart.ChartPoint>>,
  Assert<Equals<Pace.ChartReset, Chart.ChartReset>>,
  Assert<Equals<Pace.ChartAccount, Chart.ChartAccount>>,
  Assert<Equals<Pace.ChartSummaryPart, Chart.ChartSummaryPart>>,
  Assert<Equals<Pace.PaceChart, Chart.PaceChart>>,
  Assert<Equals<Pace.BankedAdviceState, Advice.BankedAdviceState>>,
  Assert<Equals<Pace.BankedResetAdvice, Advice.BankedResetAdvice>>,
  Assert<Equals<Pace.PaceBankedAdvice, Banked.PaceBankedAdvice>>,
];

export type HostsContractMatchesServer = [
  Assert<Equals<Hosts.HostListRow['engines_list'][number], Engine>>,
  Assert<Equals<keyof Hosts.HostListRow['engine_readiness'], Engine>>,
  Assert<Equals<Hosts.HostEngineReadiness, Readiness.HostEngineReadiness>>,
  Assert<Equals<Hosts.HostEngineReadinessReason, Readiness.HostEngineReadinessReason>>,
];

const CONTRACTS = ['quota-pace.ts', 'hosts.ts'];

describe('wire contracts', () => {
  it.each(CONTRACTS)('%s imports nothing', (name) => {
    const source = readFileSync(new URL(`../../../src/contracts/${name}`, import.meta.url), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/^\s*import\b|\bimport\s*\(|\brequire\s*\(|^\s*export\s[^;]*\bfrom\s*['"]/m);
  });
});
