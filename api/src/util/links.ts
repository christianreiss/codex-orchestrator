/** Addresses written out in a text, and one spelling per address to compare them by. */

const LINK = /https?:\/\/[^\s<>"'`\\]+/gi;
const DOMAIN = /(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?![\w@-]|\.\w)/gi;

/** One spelling per address: without scheme, fragment and closing slash. Null for anything not http(s). */
export function linkKey(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return `${url.host}${url.pathname.replace(/\/$/, '')}${url.search}`;
  } catch {
    return null;
  }
}
/** Every address written out in a text. Trailing punctuation belongs to the sentence. */
export function linksIn(text: string, options: { domains?: boolean } = {}): string[] {
  const found = [...text.matchAll(LINK)].flatMap(([match]) => {
    const bare = match.replace(/[.,;:!?*_~\]]+$/, '');
    // Markdown closes an address with ")", some addresses contain one.
    return bare.endsWith(')') && !bare.includes('(') ? [bare.slice(0, -1).replace(/[.,;:!?]+$/, '')] : [bare];
  });
  const sites = options.domains ? [...text.replace(LINK, ' ').matchAll(DOMAIN)].map(([match]) => `https://${match}`) : [];
  return [...found, ...sites].flatMap((link) => linkKey(link) ?? []);
}
