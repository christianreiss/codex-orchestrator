/** Loaded only when an answer holds code in a named language. Classes only: the page's CSP forbids inline styles. */
import hljs from "highlight.js/lib/common";

export function highlight(code: string, language: string): string | null {
  return hljs.getLanguage(language) ? hljs.highlight(code, { language, ignoreIllegals: true }).value : null;
}
