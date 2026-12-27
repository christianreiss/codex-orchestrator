/** A token copied from a terminal brings a line break at its end, which would no longer be the token. A text of several lines, such as a key file, needs every break it has. */
export const secretValue = (text: string): string => (/\S[^\n]*\n\s*\S/.test(text) ? text : text.replace(/[\r\n]+$/, ""));
