/**
 * One emulated Messages request with tools: the model's turn in the gateway
 * tool protocol, and the server-side loop of the web fetch tool. While the
 * model only asks for pages, the gateway opens them and lets it go on; a call
 * of the client's own tool, or the answer, ends the request. The blocks of all
 * rounds come back in order, as the Messages API returns a server tool loop.
 */
import { randomBytes } from 'node:crypto';
import type { ClaudeMessage, ClaudeMessageResponse, ClaudeResponseBlock, ClaudeUsage } from '../adapters/runner-claude.js';
import { webSearchHistoryText, type WebSearchPolicy } from '../anthropic-web-search.js';
import { sumUsage, toolUseBlocks } from './anthropic.js';
import {
  renderToolCall, renderToolResult, runToolTurn, toolCallTags, toolEndTexts, toolInstructions, toolQuotedTags, toolStopTexts,
  type ToolProtocol,
} from './protocol.js';
import { WEB_FETCH_TOOL_NAME, webFetchResultText, type WebFetcher } from './web-fetch.js';

/** The API pauses a server tool loop after ten rounds; the client sends the turn back to go on. */
const MAX_ROUNDS = 10;

export const messageText = (content: ClaudeMessageResponse['content']): string =>
  content.map((block) => (block.type === 'text' ? block.text : '')).join('');

/** The blocks after the last server tool result: the answer itself, without what was said in between. */
export function answerBlocks(content: ClaudeMessageResponse['content']): ClaudeMessageResponse['content'] {
  return content.slice(content.findLastIndex((block) => block.type !== 'text') + 1);
}

export interface ToolTurnOptions {
  webSearch?: WebSearchPolicy;
  toolTurn: true;
  stopTexts: string[];
  callTags: [string, string][];
  endTexts: string[];
  quotedTags: [string, string][];
}

export async function runToolMessages(turn: {
  protocol: ToolProtocol;
  webSearch: WebSearchPolicy | null;
  fetcher: WebFetcher | null;
  messages: ClaudeMessage[];
  signal: AbortSignal;
  /** One backend turn; `instructions` go after the request's own system prompt. */
  ask(messages: ClaudeMessage[], instructions: (string | null)[], options: ToolTurnOptions): Promise<ClaudeMessageResponse>;
  onRetry(problem: string): void;
}): Promise<ClaudeMessageResponse> {
  const { fetcher, signal } = turn;
  let { protocol, webSearch, messages } = turn;
  const content: ClaudeResponseBlock[] = [], usages: ClaudeUsage[] = [];
  for (let round = 1; ; round++) {
    const { results, turn: parsed } = await runToolTurn(
      protocol,
      (correction) => turn.ask(messages, [toolInstructions(protocol), correction], {
        ...(webSearch ? { webSearch } : {}),
        toolTurn: true, stopTexts: toolStopTexts(protocol), callTags: toolCallTags(protocol), endTexts: toolEndTexts(), quotedTags: toolQuotedTags(protocol),
      }),
      (result) => messageText(answerBlocks(result.content)),
      turn.onRetry,
    );
    usages.push(...results.map((result) => result.usage));
    const last = results[results.length - 1]!;
    // The searches and what was said between them, then the parsed end of the answer.
    const searched = last.content.slice(0, last.content.length - answerBlocks(last.content).length);
    content.push(...searched, ...(parsed.text ? [{ type: 'text' as const, text: parsed.text }] : []));
    const pages = fetcher ? parsed.calls.filter((call) => call.name === WEB_FETCH_TOOL_NAME) : [];
    const own = parsed.calls.filter((call) => !pages.includes(call));
    const finish = (stop: string | null): ClaudeMessageResponse => {
      const usage = sumUsage(usages);
      if (fetcher?.requests) usage.server_tool_use = { web_search_requests: 0, ...usage.server_tool_use, web_fetch_requests: fetcher.requests };
      return { ...last, content: [...content, ...toolUseBlocks(own)], stop_reason: stop, usage };
    };
    if (!fetcher || pages.length === 0) return finish(own.length > 0 ? 'tool_use' : last.stop_reason);

    fetcher.learnResults(searched);
    const opened = await Promise.all(pages.map(async (call) => ({
      call, id: `srvtoolu_${randomBytes(12).toString('hex')}`, result: await fetcher.open(call.input, signal),
    })));
    for (const { call, id, result } of opened) {
      content.push(
        { type: 'server_tool_use', id, name: WEB_FETCH_TOOL_NAME, input: { url: String(call.input.url ?? '') } },
        { type: 'web_fetch_tool_result', tool_use_id: id, content: result },
      );
    }
    if (own.length > 0) return finish('tool_use');
    if (round === MAX_ROUNDS) return finish('pause_turn');

    const said = [
      ...searched.map((block) => (block.type === 'text' ? block.text : webSearchHistoryText({ ...block }) ?? '')),
      parsed.text,
      ...opened.map(({ call, id }) => renderToolCall(protocol, { id, ...call })),
    ];
    const read = opened.map(({ id, result }) => renderToolResult(protocol, { id, name: WEB_FETCH_TOOL_NAME, ...webFetchResultText(result) }));
    messages = [
      ...messages,
      { role: 'assistant', content: said.filter(Boolean).join('\n\n') },
      { role: 'user', content: read.join('\n\n') },
    ];
    // The page was the forced call; now the model may answer.
    protocol = { ...protocol, choice: { mode: 'auto' } };
    webSearch = searchesLeft(webSearch, results.reduce((sum, result) => sum + (result.usage.server_tool_use?.web_search_requests ?? 0), 0));
  }
}

/** `max_uses` counts for the whole request, not for each round of it. */
function searchesLeft(policy: WebSearchPolicy | null, used: number): WebSearchPolicy | null {
  if (!policy?.max_uses) return policy;
  const left = policy.max_uses - used;
  return left > 0 ? { ...policy, max_uses: left } : null;
}
