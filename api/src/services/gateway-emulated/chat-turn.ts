/**
 * One emulated turn of an OpenAI-wire request (Chat Completions or Responses):
 * the client's function tools, the backend's web search, a JSON output format
 * and the stop sequences of a fallen-back request, in any combination.
 */
import type { WebSearchPolicy } from '../anthropic-web-search.js';
import type { RunnerLive } from '../adapters/runner-stream.js';
import { capabilitiesFor } from '../transport-capabilities.js';
import type { Engine } from '../../util/engine.js';
import type { ChatCompletionResult, OpenAiGenerationParams, OpenAiMessage, RunnerOpenAiAdapter, RunnerTurnOptions } from '../adapters/runner-openai.js';
import { sumChatUsage, withToolInstructions } from '../gateway-tools/openai.js';
import {
  runToolTurn, toolCallTags, toolEndTexts, toolInstructions, toolQuotedTags, toolStopTexts, type GatewayToolCall, type ToolProtocol,
} from '../gateway-tools/protocol.js';
import { cutChatAnswer } from './controls.js';
import { urlCitations, type WebSearchCallItem } from './openai-web-search.js';
import { runStructured, type JsonFormat } from './structured-output.js';

export interface ChatTurnRequest {
  messages: OpenAiMessage[];
  model: string;
  params: OpenAiGenerationParams;
  stops: readonly string[];
  protocol: ToolProtocol | null;
  webSearch: WebSearchPolicy | null;
  format: JsonFormat | null;
  signal: AbortSignal;
  /** Gets the text of a plain turn while it is written (`canStreamLive`). */
  live?: RunnerLive;
  /** A turn that is run again, and why (never its content). */
  onRetry(problem: string, kind: 'tool turn' | 'structured output'): void;
}

/**
 * Whether a turn's text may go out while the backend writes it. Not when the
 * finished answer may still be changed, corrected or run again: tools, web
 * search, a JSON format, or stop sequences the gateway cuts at itself.
 */
export function canStreamLive(
  engine: Engine, turn: { tools: unknown; webSearch: unknown; format: unknown; stops: readonly string[] },
): boolean {
  return capabilitiesFor('runner-cli', engine).controls.stream === 'enforced'
    && !turn.tools && !turn.webSearch && !turn.format && turn.stops.length === 0;
}

export interface ChatTurn {
  /** The answer's text and usage; tool calls are only in `calls`. */
  completion: ChatCompletionResult;
  calls: GatewayToolCall[];
  searches: WebSearchCallItem[];
}

const textOf = (completion: ChatCompletionResult): string => completion.choices[0]?.message.content ?? '';

function withText(completion: ChatCompletionResult, content: string): ChatCompletionResult {
  return { ...completion, choices: [{ ...completion.choices[0]!, message: { role: 'assistant', content } }] };
}

export async function runChatTurn(adapter: RunnerOpenAiAdapter, request: ChatTurnRequest): Promise<ChatTurn> {
  const { protocol, webSearch, format } = request;
  const attempt = async (rules: string | null): Promise<ChatTurn> => {
    const messages = rules ? withToolInstructions(request.messages, rules) : request.messages;
    const searches: WebSearchCallItem[] = [];
    const run = async (input: OpenAiMessage[], options?: RunnerTurnOptions): Promise<ChatCompletionResult> => {
      if (!webSearch) {
        return options
          ? adapter.chatCompletions(input, request.model, request.params, request.signal, options)
          : adapter.chatCompletions(input, request.model, request.params, request.signal);
      }
      const answer = await adapter.searchCompletions(input, request.model, webSearch, request.params, request.signal, options);
      searches.push(...answer.searches);
      // JSON is asked for as the final answer: what was said between searches is no part of it.
      return format ? withText(answer.completion, answer.tail) : answer.completion;
    };
    let completion: ChatCompletionResult;
    let calls: GatewayToolCall[] = [];
    if (protocol) {
      const base = toolInstructions(protocol);
      const { results, turn } = await runToolTurn(
        protocol,
        (correction) => run(withToolInstructions(messages, correction ? `${base}\n\n${correction}` : base), {
          toolTurn: true, stopTexts: toolStopTexts(protocol), callTags: toolCallTags(protocol), endTexts: toolEndTexts(), quotedTags: toolQuotedTags(protocol),
        }),
        textOf,
        (problem) => request.onRetry(problem, 'tool turn'),
      );
      completion = { ...withText(results.at(-1)!, turn.text), usage: sumChatUsage(results.map((result) => result.usage)) };
      calls = turn.calls;
    } else {
      completion = await run(messages, request.live ? { live: request.live } : undefined);
    }
    const cut = cutChatAnswer(completion, request.stops);
    // Calls follow the text: an answer that ended at a stop sequence never reached them.
    return { completion: cut, calls: cut === completion ? calls : [], searches };
  };
  const turn = await runStructured(format, attempt, {
    textOf: ({ completion, calls }) =>
      calls.length > 0 || ['length', 'content_filter'].includes(completion.choices[0]?.finish_reason ?? '') ? null : textOf(completion),
    withText: (result, json) => ({ ...result, completion: withText(result.completion, json) }),
    merge: (first, second) => ({
      ...second,
      completion: { ...second.completion, usage: sumChatUsage([first.completion.usage, second.completion.usage]) },
      searches: [...first.searches, ...second.searches],
    }),
  }, (problem) => request.onRetry(problem, 'structured output'));
  if (!webSearch || format) return turn;
  const citations = urlCitations(textOf(turn.completion));
  if (citations.length === 0) return turn;
  const choice = turn.completion.choices[0]!;
  return {
    ...turn,
    completion: {
      ...turn.completion,
      choices: [{ ...choice, message: { ...choice.message, annotations: citations.map((citation) => ({ type: 'url_citation', url_citation: citation })) } }],
    },
  };
}

