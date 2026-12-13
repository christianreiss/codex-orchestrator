import type { Engine } from '../../util/engine.js';
import { claudeRenderer } from './claude.js';
import { codexRenderer } from './codex.js';
import { grokRenderer } from './grok.js';
import { kimiRenderer } from './kimi.js';
import type { EngineRenderer } from './renderer.js';

export const ENGINE_RENDERERS: Record<Engine, EngineRenderer> = {
  codex: codexRenderer,
  claude: claudeRenderer,
  grok: grokRenderer,
  kimi: kimiRenderer,
};
