/**
 * Whether two agent names are confusable by eye or ear. Names are compared as
 * German sounds (ph=f, th=t, ch/c=k, y=i, ie=i, silent h, double letters). Two
 * names clash when they differ only in their final vowels (Rosalie/Rosalia) or
 * by one edit (two from eight letters on), or when a compound shares a part.
 */
interface Sound {
  sound: string;
  stem: string;
}

function soundOf(part: string): Sound {
  const sound = part
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replaceAll('ß', 'ss')
    .replaceAll('sch', '$')
    .replaceAll('ph', 'f')
    .replace(/ch|ck|c(?![ei])/g, 'k')
    .replaceAll('c', 'z')
    .replaceAll('y', 'i')
    .replaceAll('ie', 'i')
    .replaceAll('ei', 'ai')
    .replace(/(?<=.)h/g, '')
    .replaceAll('dt', 't')
    .replace(/(.)\1+/g, '$1');
  return { sound, stem: sound.replace(/[aeiou]+$/, '') };
}

const cache = new Map<string, Sound[]>();

/** The whole name and, for a compound, each of its parts. */
function formsOf(name: string): Sound[] {
  let forms = cache.get(name);
  if (!forms) {
    const parts = name.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean);
    forms = (parts.length > 1 ? [parts.join(''), ...parts] : parts).map(soundOf);
    cache.set(name, forms);
  }
  return forms;
}

/** Levenshtein distance of at most `edits`, without building a matrix. */
function within(a: string, b: string, edits: number, i = 0, j = 0): boolean {
  while (i < a.length && j < b.length && a[i] === b[j]) {
    i++;
    j++;
  }
  const restA = a.length - i,
    restB = b.length - j;
  if (!restA || !restB) return restA + restB <= edits;
  if (!edits || Math.abs(restA - restB) > edits) return false;
  return (
    within(a, b, edits - 1, i + 1, j + 1) ||
    within(a, b, edits - 1, i + 1, j) ||
    within(a, b, edits - 1, i, j + 1)
  );
}

/** The same sound, or only the final vowels differ. */
function same(a: Sound, b: Sound): boolean {
  return a.sound === b.sound || (a.stem === b.stem && a.stem.length > 1);
}

function close(a: Sound, b: Sound): boolean {
  const longest = Math.max(a.sound.length, b.sound.length),
    edits = longest >= 8 ? 2 : longest >= 3 ? 1 : 0;
  return Math.abs(a.sound.length - b.sound.length) <= edits && within(a.sound, b.sound, edits);
}

export function confusableNames(first: string, second: string): boolean {
  const a = formsOf(first),
    b = formsOf(second);
  // Index 0 is the whole name: only two whole names may merely resemble each
  // other; a part has to match, or every Anna compound would clash with Ada.
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++)
      if (same(a[i]!, b[j]!) || (!i && !j && close(a[i]!, b[j]!))) return true;
  return false;
}
