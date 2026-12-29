/**
 * Generation controls of a request that fell back to the subscription.
 *
 * A direct subscription request that sets `temperature` is refused: the CLIs
 * cannot honor it, and the caller can remove it. A request that fell back was
 * written for the provider's API and was valid there, so refusing it would
 * break the client the moment the provider keys stop answering. Such a request
 * therefore runs without the controls the backend lacks, and the response names
 * them in `x-gateway-ignored`. Stop sequences need no CLI support: the answer
 * is cut here (`cutChatAnswer`, `cutMessage`).
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../../http/errors.js';
import { ENGINE_GROK, ENGINE_KIMI, ENGINE_LABELS, type Engine } from '../../util/engine.js';
import type { ChatCompletionResult } from '../adapters/runner-openai.js';
import type { ClaudeMessageResponse } from '../adapters/runner-claude.js';
import { capabilitiesFor } from '../transport-capabilities.js';

/** Controls that had no effect: of a fallen-back request, and an effort the model lacks (`effort.ts`). */
export const GATEWAY_IGNORED_HEADER = 'x-gateway-ignored';

/** Add names to the header; before the answer begins. */
export function nameIgnored(reply: FastifyReply, names: readonly string[]): void {
  if (names.length === 0) return;
  const value = [reply.getHeader(GATEWAY_IGNORED_HEADER), ...names].filter(Boolean).join(', ');
  // On the raw response too: the SSE writers stream on `reply.raw`.
  reply.header(GATEWAY_IGNORED_HEADER, value);
  reply.raw.setHeader(GATEWAY_IGNORED_HEADER, value);
}

const DROPPABLE = ['max_tokens', 'temperature', 'top_p', 'top_k'] as const;

interface Controls {
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop?: string | string[];
  stop_sequences?: string[];
}

/**
 * The controls this turn runs with, and the stop sequences the gateway applies
 * itself. `dropped` names what the tool rule left out (`emulatedTools`).
 */
export function fallbackControls<P extends Controls>(
  req: FastifyRequest, reply: FastifyReply, engine: Engine, params: P, dropped: readonly string[] = [],
): { params: P; stops: string[] } {
  if (!req.gatewayFallback) return { params, stops: [] };
  const { controls } = capabilitiesFor('runner-cli', engine);
  const next = { ...params };
  const unsupported = DROPPABLE.filter((name) => next[name] !== undefined && next[name] !== null && controls[name] === 'unsupported');
  for (const name of unsupported) delete next[name];
  // An option name comes from the client; only a plain one may stand in a header.
  const ignored = [...unsupported, ...dropped.filter((name) => /^[\w.]{1,80}$/.test(name))].slice(0, 20);
  const stops = [next.stop, next.stop_sequences].flat().filter((stop): stop is string => typeof stop === 'string' && stop !== '');
  delete next.stop;
  delete next.stop_sequences;
  nameIgnored(reply, ignored);
  return { params: next, stops };
}

/** Where the first stop sequence begins and which it is; null without one. */
function firstStop(text: string, stops: readonly string[]): { at: number; stop: string } | null {
  let first: { at: number; stop: string } | null = null;
  for (const stop of stops) {
    const at = text.indexOf(stop);
    if (at !== -1 && (first === null || at < first.at)) first = { at, stop };
  }
  return first;
}

/** Text up to its first stop sequence. */
export function cutText(text: string, stops: readonly string[]): string {
  const hit = firstStop(text, stops);
  return hit ? text.slice(0, hit.at) : text;
}

/** End a chat answer at its first stop sequence; tool calls come after the text, so a cut drops them. */
export function cutChatAnswer(result: ChatCompletionResult, stops: readonly string[]): ChatCompletionResult {
  const choice = result.choices[0];
  const hit = choice ? firstStop(choice.message.content ?? '', stops) : null;
  if (!choice || !hit) return result;
  return {
    ...result,
    choices: [{ ...choice, message: { role: 'assistant', content: choice.message.content!.slice(0, hit.at) }, finish_reason: 'stop' }],
  };
}

/** The same for a message: it ends inside the text block that holds the stop sequence. */
export function cutMessage(message: ClaudeMessageResponse, stops: readonly string[]): ClaudeMessageResponse {
  for (const [index, block] of message.content.entries()) {
    const hit = block.type === 'text' ? firstStop(block.text, stops) : null;
    if (block.type !== 'text' || !hit) continue;
    return {
      ...message,
      content: [...message.content.slice(0, index), { ...block, text: block.text.slice(0, hit.at) }],
      stop_reason: 'stop_sequence',
      stop_sequence: hit.stop,
    };
  }
  return message;
}

/**
 * Responses API fields that point at state the provider keeps: the CLI has
 * never seen that conversation or prompt, and answering without it would be a
 * confident reply to half a question.
 */
export function assertNoProviderState(payload: Record<string, unknown>): void {
  const refuse = (param: string): never => {
    throw new ApiError(`${param}: This backend keeps no conversations or prompts. Send the whole input instead.`, {
      status: 400, code: 'unsupported_parameter', type: 'invalid_request_error', param,
    });
  };
  for (const param of ['previous_response_id', 'conversation']) {
    if (payload[param] !== undefined && payload[param] !== null) refuse(param);
  }
  // A stored prompt is an object; the Completions field of the same name is text.
  if (payload.prompt !== null && typeof payload.prompt === 'object') refuse('prompt');
  if (payload.background === true) {
    throw new ApiError('background: This backend answers within the request only.', {
      status: 400, code: 'unsupported_parameter', type: 'invalid_request_error', param: 'background',
    });
  }
  if (Array.isArray(payload.input)) {
    const at = payload.input.findIndex((item) => (item as { type?: unknown } | null)?.type === 'item_reference');
    if (at !== -1) refuse(`input.${at}`);
  }
}

const IMAGE_TYPES = new Set(['image', 'image_url', 'input_image']);

/** Grok and Kimi take no images; said before the provider is asked, not after the fallback. */
export function assertImagesSupported(engine: Engine, messages: unknown): void {
  if ((engine !== ENGINE_GROK && engine !== ENGINE_KIMI) || !Array.isArray(messages)) return;
  const holdsImage = (value: unknown): boolean =>
    Array.isArray(value)
      ? value.some(holdsImage)
      : !!value && typeof value === 'object' &&
        (IMAGE_TYPES.has(String((value as { type?: unknown }).type)) || holdsImage((value as { content?: unknown }).content));
  if (holdsImage(messages)) {
    throw new ApiError(`Image inputs are not supported by the ${ENGINE_LABELS[engine]} CLI transport`, {
      status: 400, code: 'unsupported_generation_control', type: 'invalid_request_error', param: 'images',
    });
  }
}
