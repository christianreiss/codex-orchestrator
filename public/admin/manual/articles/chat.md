---
title: Chat
section: Work
order: 170
summary: Iris Chat, a general assistant with its own conversations and memory: asking, speaking, files, projects, scheduled tasks, notifications and what it remembers.
sources: frontend/src/lib/components/chat/HandOver.svelte, api/src/services/chat/handover.ts, frontend/src/lib/components/chat/DocumentPanel.svelte, frontend/src/lib/components/chat/FilePreview.svelte, frontend/src/lib/components/chat/ChatView.svelte, frontend/src/lib/components/chat/ChatComposer.svelte, frontend/src/lib/components/chat/ConversationList.svelte, frontend/src/lib/components/chat/MemorySheet.svelte, frontend/src/lib/components/chat/RecapSetting.svelte, api/src/services/chat/recaps.ts, frontend/src/lib/components/chat/CreditSetting.svelte, api/src/services/chat/credit.ts, api/src/services/chat/service.ts, api/src/services/chat/agents.ts, api/src/services/chat/actions.ts, frontend/src/lib/components/chat/ActionCard.svelte, frontend/src/lib/components/chat/ImportDialog.svelte, frontend/src/lib/components/chat/ProjectPage.svelte, frontend/src/lib/components/chat/ProjectSharing.svelte, frontend/src/lib/components/chat/SaveToProject.svelte, api/src/services/chat/project-connection.ts, frontend/src/lib/components/chat/ScheduledPage.svelte, frontend/src/lib/components/chat/HistoryImportDialog.svelte, frontend/src/lib/components/chat/NotifySetting.svelte, frontend/src/lib/chat/history-reader.ts, frontend/static/chat-sw.js, frontend/src/lib/components/chat/TalkView.svelte, frontend/src/lib/components/chat/VoiceSetup.svelte, frontend/src/lib/components/chat/VoiceSettings.svelte, frontend/src/lib/components/chat/voice.svelte.ts, frontend/src/lib/chat/voice.ts, frontend/static/chat-voice-worklet.js, api/src/services/chat/talk.ts
---

**Iris Chat** is a general assistant beside the console. It answers on the
fleet's own provider accounts and keeps your conversations in Iris. Nobody else
can read them. It does not administer the fleet; that is [Chatty](chatty).

Switch between **Console** and **Chat** at the top of the sidebar or with `Ctrl J`
(`⌘ J` on a Mac); each brings you back to where you were. On a phone the switch is
under **More** and above the list of conversations. The address is `/admin/chat`. It needs the Owner or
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
- **Fleet admin:** lets this conversation read and change your installation (below).
- **Model:** choose engine, model and effort next to the field. You can change
  them in the middle of a conversation.

A draft stays with its conversation in this browser until you send it. While a
conversation still loads, **Send** waits for it.

## Speaking

Iris listens and speaks on your own server; no sound is kept. The first time,
a dialog asks you to **Download** the speech models (1.1 GB, once). The browser
asks for the microphone and needs an https address.

- **Talk:** the button where Send is, while the field is empty. Say something and
  pause: your words become a message and the answer is read to you. Speak over it
  to cut in. **Mute** stops listening, **Interrupt** stops the voice (the answer
  is still written), **End** or **Escape** goes back to the conversation.
- **Dictate:** the microphone button. The words appear at the cursor, underlined
  while they may still change. Click it again, or press **Enter** or **Escape**.
- **Read aloud:** under a finished answer; the same button stops it.
- **A recording** you attach (up to 15 minutes) becomes its text. That can take
  up to two minutes.

Voice and speed are in **Chat settings** and belong to this browser. Owners and
admins find the switch **Speaking** there.

## Answers

"Thought about it" and searches are folded to one line each; select one to open
it. Under an answer you can copy it, retry it (also with another model) or look
at its details, among them the tokens it took and whether the API credit or a
subscription paid.

**Edit** on your own message sends a changed question. The old one stays: the
arrows with `2 / 2` switch between the versions.

## API credit first

Your Anthropic keys may come with a monthly credit that lapses at the end of its
month. Owners and admins can let the chat use it up: **Chat settings → Use API
credit first**. Below stand your keys, one per account, with what is used of each
and when it renews.

Then Claude's answers, talks, research, scheduled tasks and titles use the credit
first, one key after the other. When all are used up, the subscription answers,
without a word about it.
Only if it ends in the middle of an answer do you see a note; the text stays and
**Retry** continues on the subscription. Keys without a credit are never used.
The credit counts for Claude only, and your apps' API keys are not affected.
It is entered under **API keys → Provider keys**; see [API keys](shortcuts-api).

## Asking agents

Ask the chat to find something out from an agent ("ask Sabina how web01 is
doing"). It can also look up the fleet's shared memory, projects and Skills. The
agent's answer arrives in the same conversation, marked with the agent's name,
and the chat carries on by itself, also while the page is closed. Until then a
line says whom it waits for; you can keep writing. A dot in the list and a number
in the tab's title mark what arrived while you were away.

## From a plan to an agent

Plan something with the chat until the plan stands as a document. Open it and
press **Give to an agent**. Pick an agent that is there, or **Start a new agent**
with host, engine and directory, say what should happen with the plan, and press
the button. The document goes along word for word, in the version shown. That
click is your OK: the card in the conversation says what became of it, and the
agent's answer arrives in the same chat.

In a talk, documents and cards that wait for your OK show in the talk view. A
card is decided by a click, never by voice. This needs the right to manage agent
messaging.

## Cards

Giving an agent a task, starting an agent and saving shared knowledge happen only
after you say so. The chat shows a card with the details and the exact text; the
named button does it, **Decline** does not. A card can be decided for 24 hours.
What became of it stands on the card.

## Fleet admin

Switch on **Fleet admin** below the field and the chat can do what Chatty can: "How
full are the accounts?", "Which hosts are offline?", "Take Grok off web01". It
reads the current state at once. Every change comes as a card with before and
after; for a dangerous one you type the name. If the target changed in the
meantime, nothing happens and the card says so.

The switch belongs to this one conversation and is off in every new one. Owner
and Admin have it. Passwords, keys and sign-ins stay in the console.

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

A page or app runs in a closed frame that does not reach Iris. Chrome and Edge
also keep it from the network; in Firefox and Safari it can still open a
connection and send out what is written in it. After a web page, a search or an
agent had a say in the conversation it starts only when you press **Start
preview**, and the text there says what your browser cannot prevent.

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
started; press **Keep** to keep it, or **Delete now** in the menu above it.

## Chats without memory

Switch off **Memory** above a chat when it should start without prejudice, or when
nobody else needs to know of it. It then uses no memories and nothing from your
other chats, and they learn nothing from it: nothing is saved, nothing is noted, and
other chats cannot find it. Unlike a temporary chat it stays in your list, and your
own search finds it. You can switch at any time. What was noted of the chat before is
deleted when you switch it off; memories it had already saved stay under **Chat
settings**. Your instructions, and those of a project, still apply.

## Projects

A project gathers conversations that share instructions, files and memories.
Make one with **+** beside **Projects**, open it in the list to see its
conversations, and move a conversation into one with **Move to project** in its
menu. On the project's page you write the instructions, upload or drop files,
change what the chat remembers there and start a new chat. Deleting a project
deletes its files and memories; its conversations stay.

Ask the chat to keep a text in the project, or press **Save to project** on a
document.

**Share with agents…** on the project's page puts its files and instructions into
a project of the fleet, a new one or one you have. Agents on every host can then
read and change them, and every answer reads what is there at that moment. The
instructions are the file `INSTRUCTIONS.md`; a file may have up to 4 MiB. Your
conversations and what the chat remembers stay yours. When an agent changed the
instructions while you were writing, the page shows both texts and asks. In such
a project the chat saves a file only after your click on a card. **Stop
sharing…** copies files and instructions back and leaves the fleet project as it is.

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
answer. On an iPhone or iPad add the chat to the home screen first. Signing out
ends them for this browser.

## Memory and instructions

**Chat settings** below the list shows what the chat knows about you.
Add, edit or delete entries, or switch memory off. **Your instructions** apply to
every answer, and the default model is what a new conversation starts with.

**From your other chats** is what the chat knows of earlier conversations. An hour
after the last message it notes in a few lines what you told it, and every later chat
knows of it: if you grew roses yesterday and get a horse today, it may warn you that
horses eat roses. What you say in a project stays in the project. Passwords and keys
are left out. Where a web page, a search or an agent had a say, only your own words
are read, so nobody else can write into your later chats. Open the chat a note comes
from, delete single notes, or switch them off. Chats you have not used for 90 days
are not noted. Each note is a small request on your provider account.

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

**The Iris app for Android has the chat** (1.3.0 or newer, entry **Chat**). It is
the same chat: a conversation you began here goes on there, and the other way
round.

- The list of your conversations slides in from the left. On a tablet it stands
  beside the page.
- The plus in the field attaches photos, the camera and files, and holds the
  switches: web search, research, administration (here "Fleet admin") and, for a
  new chat, a temporary one. There you also switch memory off for a chat.
- A talk goes on when the screen goes dark or you open another app; the
  notification ends it. When an agent calls you, the call goes first.
- Other apps offer Iris Chat under **Share**. What you share becomes a draft; you
  send it.
- A notification tells you when an answer is ready and you were not looking. It
  names the conversation, never what the answer says.
- Without a connection you can read your last conversations. A temporary one is
  never kept on the phone.
- Bringing conversations over and sharing a project with agents are here only.

Pair the phone under **My account → Companion devices**; see
[Agents](agent-portal).

**Without the app**, add the chat to your home screen from the browser's menu to
open it as "Iris Chat". That needs a connection; nothing is stored for offline use.
