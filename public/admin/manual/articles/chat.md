---
title: Chat
section: Work
order: 170
summary: Iris Chat, a general assistant with its own conversations and memory: asking, files, models, and what it remembers.
sources: frontend/src/lib/components/chat/ChatView.svelte, frontend/src/lib/components/chat/ChatComposer.svelte, frontend/src/lib/components/chat/ConversationList.svelte, frontend/src/lib/components/chat/MemorySheet.svelte, api/src/services/chat/service.ts, api/src/services/chat/agents.ts, api/src/services/chat/actions.ts, frontend/src/lib/components/chat/ActionCard.svelte, frontend/src/lib/components/chat/ImportDialog.svelte
---

**Iris Chat** is a general assistant beside the console. It answers on the
fleet's own provider accounts and keeps your conversations in Iris. Nobody else
can read them. It does not administer the fleet; that is [Chatty](chatty).

Open it with **Chat** in the sidebar, or at `/admin/chat`. It needs the Owner or
Admin role. It is on unless somebody switched it off; an owner or admin turns it
on again from that page.

## Asking

Write below and press **Enter**; **Shift+Enter** adds a line. On a touch screen
Enter adds a line and the arrow sends. **Stop** ends a running answer and keeps
what was written.

- **Files:** the paperclip, paste or drop. Images, PDF and text files, within
  the limits the page names when one is too large.
- **Search:** lets the model search the web. The sources stand under the answer.
- **Model:** choose engine, model and effort next to the field. You can change
  them in the middle of a conversation.

A draft stays with its conversation in this browser until you send it.

## Answers

"Thought about it" and searches are folded to one line each; select one to open
it. Under an answer you can copy it, retry it (also with another model) or look
at its details, among them the tokens it took.

**Edit** on your own message sends a changed question. The old one stays: the
arrows with `2 / 2` switch between the versions.

## Asking agents

Ask the chat to find something out from an agent ("ask Sabina how web01 is
doing"). It can also look up the fleet's shared memory, projects and Skills. The
agent's answer arrives in the same conversation, marked with the agent's name,
and the chat carries on by itself, also while the page is closed. Until then a
line says whom it waits for; you can keep writing. A dot in the list and a number
in the tab's title mark what arrived while you were away.

## Cards

Giving an agent a task, starting an agent and saving shared knowledge happen only
after you say so. The chat shows a card with the details and the exact text; the
named button does it, **Decline** does not. A card can be decided for 24 hours.
What became of it stands on the card.

## Conversations

Search by title, pin, rename, archive or delete them from the list. Deleting
removes messages and files and cannot be undone.

## Memory and instructions

**Memory and instructions** below the list shows what the chat knows about you.
Add, edit or delete entries, or switch memory off. **Your instructions** apply to
every answer, and the default model is what a new conversation starts with.

**Import** brings over what another assistant knows about you. Copy the text
it shows into the other assistant, paste the answer back and press **Import**. A
new conversation opens in which the chat saves what still holds and tells you
what it left out. Memory must be on, and it holds up to 200 entries.

## On a phone

Add the chat to your home screen from the browser's menu to open it as
"Iris Chat". It needs a connection; nothing is stored for offline use.
