import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { installState, newCommandReason } from "./install-state.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 27, 12, minute)).toISOString();
const SHOWN = at(30); // the command on screen lapses at 12:30
const none = { usedAt: null, installedAt: null, syncedAt: null };

describe("installState", () => {
  it("follows a new host from the download to its first sign-in", () => {
    assert.deepEqual(installState(undefined, SHOWN), { ...none, expiresAt: SHOWN });
    const used = { installer_expires_at: SHOWN, installer_used_at: at(2), last_cron_check: null, last_refresh: null };
    assert.deepEqual(installState(used, SHOWN), { ...none, usedAt: at(2), expiresAt: SHOWN });
    const reported = { ...used, last_cron_check: at(4) };
    assert.deepEqual(installState(reported, SHOWN), { ...none, usedAt: at(2), installedAt: at(4), expiresAt: SHOWN });
    // The sign-in is days old, the host has it since it was installed.
    assert.equal(installState({ ...reported, claude_last_refresh: "2026-12-20T08:00:00Z" }, SHOWN).syncedAt, at(4));
    // It came later, after somebody signed the engine in.
    assert.equal(installState({ ...reported, last_refresh: at(9) }, SHOWN).syncedAt, at(9));
  });
  it("does not count what an earlier install of the same host did", () => {
    const before = { last_cron_check: "2026-12-26T02:00:00Z", last_refresh: "2026-12-26T02:00:10Z" };
    assert.deepEqual(installState({ ...before, installer_expires_at: SHOWN, installer_used_at: null }, SHOWN), { ...none, expiresAt: SHOWN });
    assert.deepEqual(installState({ ...before, installer_expires_at: SHOWN, installer_used_at: at(2) }, SHOWN), { ...none, usedAt: at(2), expiresAt: SHOWN });
    // The loaded host still describes the command before this one: used, installed, and long lapsed.
    assert.deepEqual(installState({ ...before, installer_expires_at: "2026-12-26T02:20:00Z", installer_used_at: "2026-12-26T01:55:00Z" }, SHOWN), { ...none, expiresAt: SHOWN });
  });
});

describe("newCommandReason", () => {
  const when = (minute: number) => Date.parse(at(minute));
  it("offers a new command once the unused one lapsed, also on a host that was installed before", () => {
    const state = installState({ installer_expires_at: SHOWN, last_cron_check: "2026-12-26T02:00:00Z", last_refresh: "2026-12-26T02:00:10Z" }, SHOWN);
    assert.equal(newCommandReason(state, when(29)), null);
    assert.equal(newCommandReason(state, when(30)), "expired");
  });
  it("asks whether an install got stuck only after some minutes, and never once it is done", () => {
    const used = { installer_expires_at: SHOWN, installer_used_at: at(2) };
    assert.equal(newCommandReason(installState(used, SHOWN), when(3)), null);
    assert.equal(newCommandReason(installState(used, SHOWN), when(6)), "unfinished");
    assert.equal(newCommandReason(installState({ ...used, last_cron_check: at(4), last_refresh: at(4) }, SHOWN), when(60)), null);
  });
});
