/**
 * Reasoning effort on the emulated sources: Chat Completions `reasoning_effort`,
 * Responses `reasoning.effort`, Messages `output_config.effort`.
 *
 * The level goes to the CLI as its own effort setting when the model that runs
 * has it (`model-registry`; Claude's launch-only `max` included). Any other
 * value is left out and named in `x-gateway-ignored`, never refused: these
 * fields used to be dropped without a word, and a client whose wire knows a
 * level the backend lacks (`minimal`) still gets its answer. Without the field
 * the CLI keeps the model's default.
 */
import type { FastifyReply } from 'fastify';
import type { Engine } from '../../util/engine.js';
import { registryEntry } from '../model-registry/index.js';
import { capabilitiesFor } from '../transport-capabilities.js';
import { nameIgnored } from './controls.js';

const FIELD = { chat: ['reasoning_effort'], responses: ['reasoning', 'effort'], messages: ['output_config', 'effort'] } as const;

/** The effort this turn runs with, to merge into its params; empty for the model's default. */
export function turnEffort(
  reply: FastifyReply, engine: Engine, model: string, payload: Record<string, unknown>, wire: keyof typeof FIELD,
): { effort?: string } {
  const field = FIELD[wire];
  const value = field.reduce<unknown>((at, name) => (at as Record<string, unknown> | null | undefined)?.[name], payload);
  if (value === undefined || value === null) return {};
  const entry = registryEntry(engine, model);
  const levels = capabilitiesFor('runner-cli', engine).controls.effort === 'enforced'
    ? [...(entry?.efforts ?? []), ...(entry?.sessionEfforts ?? [])]
    : [];
  if (typeof value === 'string' && levels.includes(value)) return { effort: value };
  nameIgnored(reply, [field.join('.')]);
  return {};
}
