/** A found excerpt with the searched words marked; case and accents do not matter, as in the search itself. */
export interface Piece { text: string; hit: boolean }

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function markWords(excerpt: string, query: string): Piece[] {
  // One folded character remembers which of the original it came from.
  let flat = "";
  const from: number[] = [];
  let at = 0;
  for (const char of excerpt) {
    for (const piece of fold(char)) { flat += piece; for (let i = 0; i < piece.length; i++) from.push(at); }
    at += char.length;
  }
  from.push(excerpt.length);
  const marked = new Array<boolean>(excerpt.length).fill(false);
  for (const word of fold(query).split(/\s+/).filter(Boolean)) {
    for (let found = flat.indexOf(word); found >= 0; found = flat.indexOf(word, found + word.length)) {
      let end = from[found + word.length]!;
      // The accents that belong to the last letter go with it.
      while (end < excerpt.length && /\p{M}/u.test(excerpt[end]!)) end++;
      marked.fill(true, from[found]!, end);
    }
  }
  const pieces: Piece[] = [];
  for (let i = 0; i < excerpt.length; i++) {
    const last = pieces.at(-1);
    if (last && last.hit === marked[i]) last.text += excerpt[i];
    else pieces.push({ text: excerpt[i]!, hit: marked[i]! });
  }
  return pieces;
}
