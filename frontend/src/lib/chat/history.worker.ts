/** Reads an export away from the page: first what is in it, then, part by part, what was picked. */
import { parts, readExport } from "./history-reader.ts";
import type { FromReader, ToReader } from "./history-messages.ts";

const scope = self as unknown as { postMessage: (message: FromReader) => void; onmessage: ((event: MessageEvent<ToReader>) => void) | null };
const post = (message: FromReader) => scope.postMessage(message);
let file: Blob | null = null;
let proceed: (() => void) | null = null;

async function scan() {
  let found: Extract<FromReader, { type: "found" }>["items"] = [];
  for await (const { source, conversation } of readExport(file!)) {
    found.push({ source, key: conversation.key, title: conversation.title, created_at: conversation.created_at, messages: conversation.messages.length });
    if (found.length >= 200) { post({ type: "found", items: found }); found = []; }
  }
  if (found.length) post({ type: "found", items: found });
  post({ type: "scanned" });
}

async function send(keys: Set<string>, project: string | null) {
  let cut = 0;
  const picked = async function* () {
    for await (const { conversation, shortened } of readExport(file!, (key) => keys.has(key))) {
      // A key that stands twice in the export is sent once.
      if (!keys.delete(conversation.key)) continue;
      if (shortened) cut++;
      yield project ? { ...conversation, project_id: project } : conversation;
    }
  };
  let tooLarge = 0;
  for await (const conversations of parts(picked(), () => tooLarge++)) {
    const next = new Promise<void>((resolve) => (proceed = resolve));
    post({ type: "part", conversations });
    await next;
  }
  post({ type: "sent", tooLarge, shortened: cut });
}

scope.onmessage = ({ data }) => {
  if (data.type === "next") return proceed?.();
  file = data.file;
  void (data.type === "scan" ? scan() : send(new Set(data.keys), data.project))
    .catch((cause) => post({ type: "failed", message: cause instanceof Error ? cause.message : "The file could not be read." }));
};
