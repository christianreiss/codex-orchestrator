/**
 * The domain unions and the vocabulary name the same codes. The records below
 * fail `svelte-check` when a union gains or loses a member; the runtime
 * assertions fail when the JSON does.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { AgentState, DeliveryKind, NeedsKind, NeedsYouKind, RoomRecipientState, Section, Sendability } from "./types";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const vocabularyModule: string = "./vocabulary.ts";
const inboxModule: string = "./inbox.ts";
const { VOCABULARY } = (await import(vocabularyModule)) as typeof import("./vocabulary");
const { NEEDS_YOU_ORDER } = (await import(inboxModule)) as typeof import("./inbox");

const keys = <T extends string>(record: Record<T, true>) => Object.keys(record).sort();
const AGENT_STATES: Record<AgentState, true> = { working: true, ready: true, busy: true, paused: true, sleeping: true, offline: true, ended: true };
const DELIVERY_KINDS: Record<DeliveryKind, true> = {
  sending: true, not_sent: true, queued: true, waiting: true, delivering: true, retrying: true, delivered: true,
  read: true, working: true, replied: true, withdrawn: true, expired: true, failed: true,
};
const ROOM_STATES: Record<RoomRecipientState, true> = {
  not_reached: true, queued: true, delivering: true, delivered: true, working: true, answered: true, no_answer: true, expired: true, failed: true,
};
const NEEDS_KINDS: Record<NeedsKind, true> = { question: true, blocker: true, notice: true, attention: true };
const NEEDS_YOU: Record<NeedsYouKind, true> = { blocker: true, question: true, not_sent: true, notice: true, attention: true };
const SECTIONS: Record<Section, true> = { needs_you: true, working: true, ready: true, recent: true };
const SENDABILITY: Record<Sendability, true> = { now: true, waits: true, wakes: true, no: true };

describe("agents domain types", () => {
  it("name exactly the vocabulary's codes", () => {
    assert.deepEqual(keys(AGENT_STATES), Object.keys(VOCABULARY.agent_state).sort());
    assert.deepEqual(keys(ROOM_STATES), Object.keys(VOCABULARY.room_recipient).sort());
    assert.deepEqual(keys(SECTIONS), Object.keys(VOCABULARY.section).sort());
    // The vocabulary adds the daemon's "Waking agent…", which no S6 delivery carries.
    assert.deepEqual(keys(DELIVERY_KINDS), Object.keys(VOCABULARY.delivery).filter((code) => code !== "waking").sort());
    // needs_kind adds the plan variant and the local "Not sent to X".
    assert.deepEqual(keys(NEEDS_KINDS), Object.keys(VOCABULARY.needs_kind).filter((code) => code !== "plan" && code !== "not_sent").sort());
  });

  it("order every Needs-you kind once", () => {
    assert.deepEqual([...NEEDS_YOU_ORDER].sort(), keys(NEEDS_YOU));
    assert.equal(keys(SENDABILITY).length, 4);
  });
});
