import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXAMPLES_PATH, chattyPreviewExamples } from '../../../scripts/chatty-preview-examples.js';

describe('Chatty preview examples for the panel fixtures', () => {
  it('match what present() produces (regenerate with npm run chatty:examples)', () => {
    expect(JSON.parse(readFileSync(EXAMPLES_PATH, 'utf8'))).toEqual(chattyPreviewExamples());
  });
});
