---
title: Chat
section: Work
order: 170
summary: Iris Chat, a general assistant with its own conversations and memory: asking, files, projects, scheduled tasks, notifications and what it remembers.
sources: frontend/src/lib/components/chat/DocumentPanel.svelte, frontend/src/lib/components/chat/FilePreview.svelte, frontend/src/lib/components/chat/ChatView.svelte, frontend/src/lib/components/chat/ChatComposer.svelte, frontend/src/lib/components/chat/ConversationList.svelte, frontend/src/lib/components/chat/MemorySheet.svelte, api/src/services/chat/service.ts, api/src/services/chat/agents.ts, api/src/services/chat/actions.ts, frontend/src/lib/components/chat/ActionCard.svelte, frontend/src/lib/components/chat/ImportDialog.svelte, frontend/src/lib/components/chat/ProjectPage.svelte, frontend/src/lib/components/chat/ScheduledPage.svelte, frontend/src/lib/components/chat/HistoryImportDialog.svelte, frontend/src/lib/components/chat/NotifySetting.svelte, frontend/src/lib/chat/history-reader.ts, frontend/static/chat-sw.js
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

- **Files:** the paperclip, paste or drop, several at once. Any kind of file
  while the server can run code; otherwise images, PDF and text files. The page
  says when one is too large.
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

## Research

For a question that takes real digging, switch on **Research** before you send.
The chat plans up to six questions, searches them, reads the pages and writes a
report with numbered sources as a document beside the conversation. Only pages it
opened count as sources. This takes several minutes, goes on when you close the
page, and can be stopped. The switch applies to one message.

## Files and programs

The chat can run Python, JavaScript and Bash on the files of a conversation, in
an isolated place without network access. "Ran a program" opens to the code and
what it printed. Files it makes stand in the answer: a chart as a picture, the
others as cards. Select one for a preview (pictures, tables with their sheets,
pages, text) or download it; **Download all** takes every file of an answer.

## Documents

A longer text, a page, a small app or a drawing opens beside the conversation,
on a phone over it. There you can switch between preview and source, look at
earlier versions and **Restore** one, edit and save, copy and download (text
documents also as Word or PDF). If the document changed while you were editing,
your text stays and you can load the new version.

A page or app runs in a closed frame that reaches neither Iris nor the network.
After a web page, a search or an agent had a say in the conversation it starts
only when you press **Start preview**.

The files button at the top lists all documents and files of the conversation.

## Conversations

Pin, rename, archive, export or delete them from their menu in the list.
Deleting removes messages and files and cannot be undone. **Export as**
Markdown, Word or PDF takes the version on show, with documents and programs.

The search field finds titles at once and, from two characters on, words in
messages. All words must stand in one message. Select a result to open the
conversation at that message. The newest conversations are searched first; the
page says so when there was no time for all of them.

## Temporary chats

Switch on **Temporary** above a new chat. It is not listed, not searched, not
remembered and cannot look into other chats. It is deleted 24 hours after it
started; press **Keep** to keep it.

## Projects

A project gathers conversations that share instructions, files and memories.
Make one with **+** beside **Projects**, open it in the list to see its
conversations, and move a conversation into one with **Move to project** in its
menu. On the project's page you write the instructions, upload or drop files,
change what the chat remembers there and start a new chat. Deleting a project
deletes its files and memories; its conversations stay.

## Scheduled tasks

A task sends its text as your message once, daily, on working days, weekly,
monthly, every few hours or by a cron expression, at most every 15 minutes.
Create one under **Scheduled**, or ask the chat, which shows a card to approve.
Each run is an ordinary answer, in a new conversation or always in the same one.
What needs your click waits as a card. You can pause a task, run it now, change
it or delete it; its conversations stay.

## Notifications

In **Chat settings** switch on **Notify me on this device** and allow
notifications when the browser asks. You are told when an answer is finished and
nobody is looking. A notification carries the conversation's title, never the
answer. On an iPhone or iPad add the chat to the home screen first.

## Memory and instructions

**Chat settings** below the list shows what the chat knows about you.
Add, edit or delete entries, or switch memory off. **Your instructions** apply to
every answer, and the default model is what a new conversation starts with.

**Import** brings over what another assistant knows about you. Copy the text
it shows into the other assistant, paste the answer back and press **Import**. A
new conversation opens in which the chat saves what still holds and tells you
what it left out. Memory must be on, and it holds up to 200 entries.

## Bringing conversations over

Ask claude.ai or ChatGPT for your data export. In **Chat settings** press
**Import from claude.ai or ChatGPT** and pick the ZIP file or
`conversations.json`. The file is read in your browser. You see title, date and
number of messages of each conversation, pick some or all, and only those are
sent. What was imported before is skipped. Attachments are kept where the export
holds their text; pictures and other files are not in it.

## On a phone

Add the chat to your home screen from the browser's menu to open it as
"Iris Chat". It needs a connection; nothing is stored for offline use.
