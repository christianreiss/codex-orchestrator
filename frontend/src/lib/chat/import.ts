/** Bringing over what another assistant stored: the question to ask it, and the message that hands its answer to the chat. */
export const EXPORT_PROMPT = `List everything you have stored about me: saved memories, custom instructions, who I am, my projects and my preferences.
Group it under headings, one fact per line as a Markdown list, and add the date where you know it.
Quote my own instructions word for word. Do not summarize or leave anything out.`;

export const IMPORT_INTRODUCTION = `This is what another assistant stored about me. Save what still holds to your memory, one short fact each, and leave out what is outdated or only mattered once. Then tell me briefly what you saved and what you left out. Answer in the language of the notes.`;

export const MEMORY_LIMIT = 200;
/** From here on the dialog says that not much more fits. */
export const MEMORY_NEARLY_FULL = 180;

export const importMessage = (notes: string): string => `${IMPORT_INTRODUCTION}\n\n---\n\n${notes.trim()}`;
export const importRoom = (textChars: number): number => textChars - importMessage("").length;
