# Calls

An agent that urgently needs the operator can ring their phone and talk: the Android app rings, the
agent's words are read out, what the operator says reaches the agent as text, and both can hang up.

It is for what burns. Everything else stays a question in the portal.

## What it takes

- The app from 1.2.0 on a paired phone, with Firebase set up on the server ([android-companion.md](android-companion.md)).
- The voice service `chat-voice` with its models downloaded ([chat.md](chat.md), "Speaking"). A server
  whose Iris Chat can speak needs nothing else.
- The switch **Settings → Agents → Calls from agents**, on by default (`agent_calls_enabled`), and
  `chat_voice_enabled` and `agent_portal_enabled`.

Without a phone that can be called, agents see neither the tools nor a word about them.

## One call

1. `call_start` opens the line to the voice service and rings every phone that may answer. The models
   load and the first sentence is made while it rings, so the agent speaks as soon as somebody answers.
2. It rings for 45 seconds. The first phone to answer has the call; the others fall silent.
3. What the operator says comes back as the result of the tool call the agent is waiting in. That is
   inside its running turn, so it works the same on all four engines.
4. The agent says "one moment" with `wait_seconds: 0` and works on. The line stays open, the phone shows
   that the agent is busy, and what is said meanwhile comes with its next `call_say`.
5. Either side hangs up. What was said is written into the agent's chat as one message.

**Nobody answers, or somebody declines:** the server puts the agent's question in the portal, once. If
the agent already has an open question there, that one stays.

**Words are not lost.** `hang_up` does nothing while the agent has not read everything. Somebody who hangs up
in the middle of a sentence has still said it: it is understood before the call ends. Words for an agent that
has ended its turn go to it as a portal message of their own, never as the answer to a question that is open there.

| Limit | |
| --- | --- |
| Rings | 45 s |
| Calls at the same time | one on the whole server |
| Calls of one agent | one in 10 minutes; not counted when the network or the server ended it |
| Agent says nothing | cut after 3 minutes |
| Phone without network | 20 s to come back; sentences it had not played come again |
| Length | 30 minutes |

Quiet hours are the phone's business: its "do not disturb" applies, and there is no second one here.

**How fast it is.** Hearing and speaking take one to two seconds together (chat.md). The rest is the
agent: every answer is a turn of its model over its whole context. Expect radio, not a telephone.

## What is kept

No sound, neither on the server nor on the phone. The words are kept where the agent's other messages
are. The activity log says who called, how it ended and how long it took, never what was said. A call
lives in the memory of the API: a restart ends it, after the words were written down.

The push that rings goes through Google and carries the agent's name and the one-line reason, like the
summary of any other push.

## Who may answer

A paired phone whose user has `agent_portal.manage` and `agent_portal.reveal_transcript`: the same people
who could answer the question in the portal. What is said on the phone counts like that answer. Answering
needs an unlocked phone. The rights are checked again every second of the call; a removed phone is cut off.

## The tools

| Tool | |
| --- | --- |
| `call_start {reason, text, request_id, wait_seconds?}` | Rings. `reason` stands on the screen, `text` is said first |
| `call_say {text?, wait_seconds?, hang_up?, request_id?}` | Speaks and listens; without `text` only listens |

Both answer `{call_id, state: ringing|open|ended, heard, not_heard?, operator_speaking?, outcome?, next}`.
`heard` is what the operator said since the last answer. `not_heard` is what the agent said and the
operator talked over. `outcome` is `agent_hung_up`, `operator_hung_up`, `declined`, `missed`,
`agent_silent`, `connection_lost`, `too_long`, `voice_failed` or `stopped`.

Refusals: `call_agent_required`, `calls_disabled`, `call_no_phone`, `call_busy`, `call_too_soon`
(`retry_after_seconds`), `call_push_failed`, and `voice_missing` / `voice_unreachable` from the voice service.

When to call and how to speak is in the managed Skill `fleet-call`.

## The app's side

Under `/companion/v1`, with the device bearer:

| Route | |
| --- | --- |
| `GET /calls/current` | `{call: null}` or the call that rings or that this phone is in: `{call_id, state, agent_name, engine, reason, target_id, expires_at}` |
| `POST /calls/:id/decline` | Declines while it rings; hangs up for the phone that has the call, when its socket is gone |
| `GET /calls/:id/audio` | WebSocket. Opening it answers the call, or comes back into it |

The socket speaks the language of chat.md, "The socket": binary messages up are the microphone (16-bit
little-endian, one channel, 16 kHz), `audio` with its binary message comes down, and `played`, `hush`,
`speech`, `resume`, `heard` and `end` mean the same. On top of that:

| Message | Meaning |
| --- | --- |
| `{type: 'call', call_id, agent, engine, reason, seconds, agent_listens}` | First message after connecting; pieces that were not played yet follow |
| `{type: 'agent', listens}` | Whether the agent is waiting for words or busy with something |
| `{type: 'ended', reason}` | The call is over; `reason` is the outcome |
| `{type: 'hangup'}` (from the phone) | Hangs up |

A phone sends its microphone all the time, silence while it is muted; after 8 seconds without a message
the server takes it for gone. The socket closes with 1000 and the outcome, or 4003 with `call_over`,
`call_taken` or `replaced`.

Pushes, only to devices with push protocol 5: `call` (`call_id`, `target_id`, `agent_name`, `engine`,
`reason`, `expires_at`) and `call_ended` (`call_id`, `target_id`, `reason`: an outcome or
`answered_elsewhere`). They go straight to Firebase, not through `companion_notifications`, whose retry
after half a minute is too late for a ringing phone.

## Code

`api/src/services/calls/` (`service.ts`, `call.ts`, `ring.ts`, `words.ts`), the voice line shared with Iris
Chat in `api/src/services/chat/line.ts`, `api/src/services/mcp-tools/calls.ts`,
`api/src/routes/companion/calls.ts`, `api/src/routes/admin/calls/`. `api/scripts/verify-call.ts` plays the
phone and measures how long the agent takes.
