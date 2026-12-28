/** Written text as somebody would read it out, in pieces the voice can begin with early. */

const EMOJI = /\p{Extended_Pictographic}|\u200d|\ufe0f|\u20e3/gu;

/** Markdown without what only the eye needs. */
export function spoken(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/\$\$[\s\S]*?\$\$/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<?https?:\/\/(?:www\.)?([^\s/>)]+)[^\s>)]*>?/g, '$1')
    .replace(/<\/?[a-z][^>\n]*>/gi, '')
    .split('\n')
    .map((line) => {
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line)) return '';
      if (/^\s*\|.*\|\s*$/.test(line)) return `${line.split('|').map((cell) => cell.trim()).filter(Boolean).join(', ')}.`;
      const bare = line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ x]\]\s*)?)+/i, '');
      const text = bare.replace(/\*\*|__|~~|`/g, '').replace(/(^|[\s(])[*_](\S(?:[^*_]*\S)?)[*_](?=[\s).,;:!?]|$)/g, '$1$2').trimEnd();
      // A heading or an item is a sentence of its own, whether it ends like one or not.
      return bare !== line && /[\p{L}\p{N})]$/u.test(text) ? `${text}.` : text;
    })
    .join('\n')
    .replace(EMOJI, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n\s*/g, '\n')
    .trim();
}

/** A full stop after these ends no sentence. */
const SHORT = /(?:^|[\s(])(?:\p{L}|\d{1,4}|Dr|Prof|Nr|St|Str|Hr|Fr|ca|bzw|usw|etc|evtl|ggf|inkl|max|min|sog|vgl|Mr|Mrs|Ms|vs|approx|e\.g|i\.e|z\. ?B|d\. ?h|u\. ?a)\.$/u;
const END = /[.!?…]["'“”»«)\]]*(?=\s)|\n+/gu;
const CLAUSE = /[,;:–—](?=\s)/gu;
const BLOCK = /```[\s\S]*?```|\$\$[\s\S]*?\$\$/g;
/** The voice takes a sentence at a time; a longer one is cut at a comma or a space. */
const LONGEST = 280;
/** Where a comma may cut the first pieces, from and up to. Making one takes half as long as hearing it, so each may be about twice the one before. */
const FIRST: ReadonlyArray<[from: number, to: number]> = [[12, 12], [25, 55], [40, 110]];

/** Cuts a text that is still being written into sentences. The first pieces may be parts of one, so that the voice begins early and never waits for the next. */
export class Sentences {
  private rest = '';
  private said = 0;

  feed(text: string): string[] {
    // A program or a formula is not read out, and what follows waits until it is closed.
    this.rest = (this.rest + text).replace(BLOCK, '\n');
    const open = this.rest.search(/```|\$\$/), pieces: string[] = [];
    for (let end = open < 0 ? this.rest.length : open, cut; (cut = this.boundary(this.rest.slice(0, end))); end -= cut) {
      pieces.push(...this.say(this.rest.slice(0, cut)));
      this.rest = this.rest.slice(cut);
    }
    return pieces;
  }
  end(): string[] {
    const pieces = [...this.feed('\n'), ...this.say(this.rest.replace(/(?:```|\$\$)[\s\S]*$/, ''))];
    this.rest = '';
    return pieces;
  }
  private say(raw: string): string[] {
    const text = spoken(raw).replace(/\n/g, ' ');
    if (!/[\p{L}\p{N}]/u.test(text)) return [];
    const pieces = fitting(text);
    this.said += pieces.length;
    return pieces;
  }
  private boundary(text: string): number {
    const [from, to] = FIRST[this.said] ?? [LONGEST, LONGEST];
    let sentence = 0;
    for (const match of text.matchAll(END)) {
      if (!text.slice(0, match.index).trim() || (match[0].startsWith('.') && SHORT.test(text.slice(0, match.index + 1)))) continue;
      sentence = match.index + match[0].length;
      break;
    }
    if (sentence ? sentence <= to : text.length <= to) return sentence;
    const commas = [...text.slice(0, sentence || undefined).matchAll(CLAUSE)].map((match) => match.index + 1).filter((at) => at > from);
    return commas.findLast((at) => at <= to) ?? commas[0] ?? sentence;
  }
}
function fitting(text: string): string[] {
  const pieces: string[] = [];
  while (text.length > LONGEST) {
    const part = text.slice(0, LONGEST), at = Math.max(part.lastIndexOf(', '), part.lastIndexOf('; ')) + 1 || part.lastIndexOf(' ') || LONGEST;
    pieces.push(text.slice(0, at).trim());
    text = text.slice(at).trim();
  }
  return text ? [...pieces, text] : pieces;
}

const WORDS: Record<string, string> = {
  de: 'der die das und ist nicht ein eine ich du sie wir mit für auf den dem zu von es im auch aber wie noch wird kann',
  en: 'the and is are you to of in it that for with on this have not be was can will at or your from',
  fr: 'le la les et est une des vous je pour dans pas que qui sur avec ce il elle du au mais',
  es: 'el la los las y es una que de para con por no en se lo como más pero muy está',
  it: 'il lo gli e è una che di per con non sono nel della come più ma anche questo',
  nl: 'de het een en is niet ik je van met voor op dat zijn ook maar wordt kan naar aan',
  pt: 'o os as e é uma que de para com não em se por mais mas como está você do da',
  pl: 'i w na nie to jest się z do że jak ale dla czy co tak po od przez',
  sv: 'och är det som en ett på för med inte jag du att av till den har om kan men',
  da: 'og er det som en et på for med ikke jeg du at af til den har om kan men',
  tr: 've bir bu için ile de da ne çok daha gibi değil ama var mı ben sen',
  cs: 'a je se na to v že s z do ale jak pro by jsem není také nebo tak',
};
const SCRIPTS: Array<[language: string, letters: RegExp, sign?: RegExp]> = [
  ['uk', /[\u0400-\u04ff]/g, /[іїєґ]/i], ['ru', /[\u0400-\u04ff]/g], ['el', /[\u0370-\u03ff]/g], ['ar', /[\u0600-\u06ff]/g], ['hi', /[\u0900-\u097f]/g], ['ko', /[\uac00-\ud7af]/g], ['ja', /[\u3040-\u30ff\u4e00-\u9fff]/g, /[\u3040-\u30ff]/],
];
/** The language the voice should speak: `before` until the text clearly says otherwise, and `na` lets the voice decide. */
export function languageOf(text: string, before = 'na'): string {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  for (const [language, own, sign] of SCRIPTS) if ((text.match(own)?.length ?? 0) > letters / 2 && (!sign || sign.test(text))) return language;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const hits = (language: string) => {
    const known = new Set(WORDS[language]?.split(' '));
    return words.filter((word) => known.has(word)).length;
  };
  let best = before, most = Math.max(before === 'na' ? 0 : 1, hits(before));
  for (const language of Object.keys(WORDS)) if (hits(language) > most) [best, most] = [language, hits(language)];
  return best;
}

const NODS = new Set('ja jaja okay ok mhm hm hmm aha genau gut klar stimmt richtig yes yeah yep right sure uh huh oh ah'.split(' '));
/** "Mhm" while somebody else speaks means: go on. */
export function isNod(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.length > 0 && words.length <= 2 && words.every((word) => NODS.has(word));
}
