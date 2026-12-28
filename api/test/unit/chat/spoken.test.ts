import { describe, expect, it } from 'vitest';
import { isNod, languageOf, Sentences, spoken } from '../../../src/services/chat/spoken.js';

/** As it arrives: a few letters at a time. */
function stream(text: string, size = 3): string[] {
  const sentences = new Sentences(), pieces: string[] = [];
  for (let at = 0; at < text.length; at += size) pieces.push(...sentences.feed(text.slice(at, at + size)));
  return [...pieces, ...sentences.end()];
}

describe('what the voice reads out', () => {
  it('leaves out what only the eye needs', () => {
    expect(spoken('## Kurz\n\n- **Fünf** Minuten\n- _Salz_ und `Pfeffer`\n\n| Ei | Zeit |\n| --- | --- |\n| weich | 5 |\n\nSiehe [Rezept](https://a.example/x) 🍳 oder https://www.b.example/y?z=1.'))
      .toBe('Kurz.\nFünf Minuten.\nSalz und Pfeffer.\nEi, Zeit.\nweich, 5.\nSiehe Rezept oder b.example');
    expect(spoken('Davor\n```bash\nrm -rf x\n```\ndanach, snake_case_name bleibt')).toBe('Davor\ndanach, snake_case_name bleibt');
  });

  it('begins with the first half sentence and goes on by sentences, however the text arrives', () => {
    const text = 'Etwa fünf bis sechs Minuten, wenn das Ei kalt ist. Bei Dr. Meier, z. B. am 3. Mai, reichen 4.5 Minuten! Gut?';
    for (const size of [1, 3, 7, 500])
      expect(stream(text, size)).toEqual(['Etwa fünf bis sechs Minuten,', 'wenn das Ei kalt ist.', 'Bei Dr. Meier, z. B. am 3. Mai, reichen 4.5 Minuten!', 'Gut?']);
    expect(stream('Ja, gern.')).toEqual(['Ja, gern.']);
  });

  it('lets the pieces grow, so that the next one is ready before the last one ends', () => {
    const text = 'Sechs Minuten. Das gilt für ein mittelgroßes Ei aus dem Kühlschrank, das du ins schon kochende Wasser legst; dann ist das Eiweiß fest und das Eigelb flüssig, und bei einem großen Ei nimmst du eher sieben, vielleicht auch acht. Gut?';
    for (const size of [1, 3, 7, 500])
      expect(stream(text, size)).toEqual([
        'Sechs Minuten.', 'Das gilt für ein mittelgroßes Ei aus dem Kühlschrank,', 'das du ins schon kochende Wasser legst; dann ist das Eiweiß fest und das Eigelb flüssig,',
        'und bei einem großen Ei nimmst du eher sieben, vielleicht auch acht.', 'Gut?',
      ]);
  });

  it('never reads a program out, even while it is still being written', () => {
    expect(stream('Hier ist es.\n```js\nconst a = 1. Und mehr.\n```\nFertig.')).toEqual(['Hier ist es.', 'Fertig.']);
    expect(stream('Hier ist es.\n```js\nconst a = 1. Und mehr.')).toEqual(['Hier ist es.']);
  });

  it('cuts what is too long for one breath', () => {
    const pieces = stream(`Das ist lang, ${'und es geht immer weiter, '.repeat(30)}bis zum Schluss.`);
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThanOrEqual(280);
    expect(pieces.join(' ')).toContain('bis zum Schluss.');
  });

  it('knows the language', () => {
    expect(['Das ist nicht der richtige Weg', 'This is not the right way', 'Ce n’est pas le bon chemin pour vous', 'Это не так', 'Hm'].map((text) => languageOf(text))).toEqual(['de', 'en', 'fr', 'ru', 'na']);
    // One short word is no reason to change it, a clear sentence is.
    expect(['Etwa fünf Minuten, w', 'Das heißt „спасибо“', 'Good morning, how are you?'].map((text) => languageOf(text, 'de'))).toEqual(['de', 'de', 'en']);
  });

  it('tells a nod from a word', () => {
    expect(['Mhm.', 'Ja, genau.', 'Okay', 'Ja, aber warum?', 'Stopp.', ''].map(isNod)).toEqual([true, true, true, false, false, false]);
  });
});
