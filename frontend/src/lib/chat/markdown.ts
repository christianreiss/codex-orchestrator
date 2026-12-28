/**
 * Markdown for chat answers, built to stream: finished blocks are cut off once and keep their identity, only the
 * last, still open block is read and drawn again. No raw HTML and no remote images (they would leak what is read).
 * Pure: the caller sanitizes the HTML and hands in the highlighter and the math renderer once they are loaded.
 */
import { Marked, Renderer, type Token, type Tokens, type TokenizerAndRendererExtension } from "marked";

export interface Block { start: number; raw: string }
export interface Enhancers {
  highlight?: (code: string, language: string) => string | null;
  math?: (tex: string, display: boolean) => string;
}
export interface Rendered { html: string; needsHighlight: boolean; needsMath: boolean }

export const escapeHtml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

type MathToken = Tokens.Generic & { tex: string; display: boolean; open?: boolean };
let enhancers: Enhancers = {};
let needsMath = false;
let needsHighlight = false;

function mathHtml(token: MathToken): string {
  const tag = token.display ? "div" : "span";
  if (token.open) return `<${tag} class="chat-tex">${escapeHtml(token.raw)}</${tag}>`;
  needsMath ||= true;
  return enhancers.math ? `<${tag} class="chat-math">${enhancers.math(token.tex, token.display)}</${tag}>` : `<${tag} class="chat-tex">${escapeHtml(token.raw)}</${tag}>`;
}

const blockMath: TokenizerAndRendererExtension = {
  name: "blockMath",
  level: "block",
  start: (src) => src.match(/^ {0,3}(?:\$\$|\\\[)/m)?.index,
  tokenizer(src) {
    const closed = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n+|$)/.exec(src);
    if (closed) return { type: "blockMath", raw: closed[0], tex: (closed[1] ?? closed[2]).trim(), display: true };
    const open = /^ {0,3}(?:\$\$|\\\[)(?![\s\S]*?(?:\$\$|\\\]))[\s\S]*$/.exec(src);
    if (open) return { type: "blockMath", raw: open[0], tex: "", display: true, open: true };
    return undefined;
  },
  renderer: (token) => mathHtml(token as MathToken),
};
const inlineMath: TokenizerAndRendererExtension = {
  name: "inlineMath",
  level: "inline",
  start: (src) => src.match(/\$|\\\(|\\\[/)?.index,
  tokenizer(src) {
    const display = /^(?:\$\$([^$]+?)\$\$|\\\[([\s\S]+?)\\\])/.exec(src);
    if (display) return { type: "inlineMath", raw: display[0], tex: (display[1] ?? display[2]).trim(), display: true };
    // A dollar amount is not math: no space inside the dollars, and no digit right after the closing one.
    const inline = /^(?:\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<![\s\\])\$(?!\d)|\\\((.+?)\\\))/.exec(src);
    if (inline) return { type: "inlineMath", raw: inline[0], tex: inline[1] ?? inline[2], display: false };
    return undefined;
  },
  renderer: (token) => mathHtml(token as MathToken),
};

const link = (href: string, title: string | null | undefined, inner: string) =>
  `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ""} target="_blank" rel="noopener noreferrer">${inner}</a>`;
const safeHref = (href: string) => /^(?:https?:|mailto:)/i.test(href.trim());

const marked = new Marked({ gfm: true, breaks: true, async: false });
marked.use({
  extensions: [blockMath, inlineMath],
  renderer: {
    // Raw HTML of the model is shown as the text it is.
    html: (token) => escapeHtml(token.text),
    // A remote image would tell its server who is reading: it is a link.
    image: ({ href, title, text }) => (safeHref(href) ? link(href, title, escapeHtml(text || href)) : escapeHtml(text)),
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!safeHref(href)) return inner;
      // A citation: small and raised, and the source's address shows on hover.
      return /^\[\d{1,3}\]$/.test(inner) ? `<sup class="chat-cite">${link(href, title || href, inner)}</sup>` : link(href, title, inner);
    },
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0].toLowerCase().replace(/[^\w+#.-]/g, "");
      if (language) needsHighlight ||= true;
      const colored = language ? enhancers.highlight?.(text, language) : null;
      return `<figure class="chat-code"><figcaption><span>${escapeHtml(language || "code")}</span><button type="button" data-copy-code>Copy</button></figcaption><pre tabindex="0"><code>${colored ?? escapeHtml(text)}</code></pre></figure>`;
    },
    table(token) {
      return `<div class="chat-table" tabindex="0" role="region" aria-label="Table">${Renderer.prototype.table.call(this, token)}</div>`;
    },
  },
});

export function renderBlock(raw: string, using: Enhancers = {}): Rendered {
  enhancers = using;
  needsMath = needsHighlight = false;
  const html = marked.parse(raw) as string;
  enhancers = {};
  return { html, needsMath, needsHighlight };
}

/** Cuts the tokens of `text` into blocks, up to (with `keepLast`) but not including the last one. */
function cut(text: string, offset: number, keepLast: boolean): { blocks: Block[]; length: number } {
  const tokens: Token[] = marked.lexer(text);
  let end = tokens.length;
  if (keepLast) {
    while (end > 0 && tokens[end - 1].type === "space") end--;
    end--;
  }
  const blocks: Block[] = [];
  let length = 0;
  for (let i = 0; i < end; i++) {
    const { raw, type } = tokens[i];
    // A token that does not stand where its text says would cut the answer apart: leave the rest open.
    if (!text.startsWith(raw, length)) break;
    if (type !== "space") blocks.push({ start: offset + length, raw });
    length += raw.length;
  }
  return { blocks, length };
}

/** A splitter for one growing answer. Finished blocks are the same objects call after call. */
export function blockSplitter(): (text: string, streaming: boolean) => Block[] {
  let finished: Block[] = [];
  let done = "";
  let tail: Block | null = null;
  return (input, streaming) => {
    const text = input.replace(/\r\n?/g, "\n");
    if (!text.startsWith(done)) { finished = []; done = ""; tail = null; }
    if (streaming) {
      // Only whole lines can finish a block: a lone "-" may still turn into the next item of the list above.
      const whole = text.lastIndexOf("\n") + 1;
      if (whole > done.length) {
        const found = cut(text.slice(done.length, whole), done.length, true);
        finished = [...finished, ...found.blocks];
        done = text.slice(0, done.length + found.length);
      }
      // A half-written closing fence would flash as content of the block for a frame.
      const raw = text.slice(done.length).replace(/\n {0,3}(?:`{1,2}|~{1,2})$/, "\n");
      if (!raw.trim()) return finished;
      if (tail?.start !== done.length || tail.raw !== raw) tail = { start: done.length, raw };
      return [...finished, tail];
    }
    const rest = text.slice(done.length);
    if (!rest.trim()) return finished;
    const found = cut(rest, done.length, false);
    const left = rest.slice(found.length);
    return [...finished, ...found.blocks, ...(left.trim() ? [{ start: done.length + found.length, raw: left }] : [])];
  };
}
