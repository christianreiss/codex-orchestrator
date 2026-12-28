/** Which engine, model and effort answer: the first stored choice the server still offers. */
import type { ChatEngine, ChatStatus, Selection } from "../api/chat.ts";

export function modelOf(engines: ChatEngine[], selection: Selection | null | undefined) {
  if (!selection) return null;
  const engine = engines.find((e) => e.engine === selection.engine);
  const model = engine?.models.find((m) => m.id === selection.model);
  return engine && model ? { engine, model } : null;
}

function fit(engines: ChatEngine[], selection: Selection | null | undefined): Selection | null {
  const found = modelOf(engines, selection);
  if (!found || !found.engine.available) return null;
  const { model } = found;
  const effort = selection!.effort && model.efforts.includes(selection!.effort) ? selection!.effort : model.default_effort;
  return { engine: found.engine.engine, model: model.id, effort };
}

export function resolveSelection(status: Pick<ChatStatus, "engines" | "default">, ...wanted: Array<Selection | null | undefined>): Selection | null {
  for (const selection of [...wanted, status.default]) {
    const fitting = fit(status.engines, selection);
    if (fitting) return fitting;
  }
  const engine = status.engines.find((e) => e.available && e.models.length);
  const model = engine?.models[0];
  return engine && model ? { engine: engine.engine, model: model.id, effort: model.default_effort } : null;
}
