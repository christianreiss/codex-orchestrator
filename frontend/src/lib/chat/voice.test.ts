import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { appendHeard, closeWords, dictated, VoiceMachine, type VoiceMode } from "./voice.ts";

function machine(mode: VoiceMode) {
  const log: string[] = [];
  const sent: any[] = [];
  const made = new VoiceMachine(mode, {
    send: (m) => sent.push(m instanceof ArrayBuffer ? "sound" : m),
    play: (id) => log.push(`play ${id}`), pause: () => log.push("pause"), resume: () => log.push("resume"), drop: () => log.push("drop"),
    change: () => {}, answer: (run) => log.push(`answer ${run}`), done: () => log.push("done"),
  });
  const piece = (id: number, text: string) => { made.message({ type: "audio", id, rate: 24000, text }); made.sound(new ArrayBuffer(4)); };
  return { made, log, sent, piece };
}

test("a turn goes from listening over thinking to speaking and back", () => {
  const { made, log, sent, piece } = machine("talk");
  assert.equal(made.view.phase, "connecting");
  made.message({ type: "ready" });
  made.message({ type: "heard", text: "how full", final: false });
  assert.equal(made.view.phase, "listening");
  made.message({ type: "heard", text: "How full is the disk?", final: true });
  made.message({ type: "hush" });
  assert.equal(made.view.phase, "thinking");
  made.message({ type: "answer", run_id: "r1" });
  piece(1, "Almost.");
  piece(2, "Ninety percent.");
  made.started(1);
  assert.deepEqual([made.view.phase, made.view.saying], ["speaking", "Almost."]);
  made.ended(1);
  made.started(2);
  made.ended(2);
  assert.equal(made.view.phase, "thinking");
  made.message({ type: "end" });
  assert.equal(made.view.phase, "listening");
  assert.deepEqual(sent, [{ type: "played", id: 1 }, { type: "played", id: 2 }]);
  assert.ok(log.includes("answer r1"));
});

test("speaking over it pauses, a nod resumes, and a dropped piece is never reported", () => {
  const { made, log, sent, piece } = machine("talk");
  made.message({ type: "ready" });
  piece(1, "A long sentence.");
  made.started(1);
  made.message({ type: "speech" });
  assert.equal(made.view.phase, "listening");
  made.message({ type: "resume" });
  assert.equal(made.view.phase, "speaking");
  made.interrupt();
  made.ended(1);
  assert.deepEqual(sent, [{ type: "hush" }]);
  assert.deepEqual(log.slice(-3), ["pause", "resume", "drop"]);
  made.sound(new ArrayBuffer(4));
  assert.equal(log.filter((l) => l.startsWith("play")).length, 1);
});

test("muted it sends silence", () => {
  const sounds: ArrayBuffer[] = [];
  const made = new VoiceMachine("talk", { send: (message) => void (message instanceof ArrayBuffer && sounds.push(message)), play() {}, pause() {}, resume() {}, drop() {}, change() {} });
  made.mute(true);
  made.microphone(new Int16Array([7, 7]).buffer);
  made.mute(false);
  made.microphone(new Int16Array([7, 7]).buffer);
  assert.deepEqual(sounds.map((sound) => [...new Int16Array(sound)]), [[0, 0], [7, 7]]);
});

test("the microphone is sent until finishing, and finish waits for ready", () => {
  const { made, sent, log } = machine("dictate");
  made.microphone(new ArrayBuffer(1024));
  made.finish();
  made.microphone(new ArrayBuffer(1024));
  assert.deepEqual(sent, ["sound"]);
  made.message({ type: "ready" });
  assert.deepEqual(sent, ["sound", { type: "finish" }]);
  made.message({ type: "finished" });
  assert.deepEqual(log, ["done"]);
});

test("words go in at the cursor with the spaces writing would have", () => {
  assert.deepEqual(dictated("Please", "now.", "", "check the"), { text: "Please check the now.", from: 7, to: 16 });
  assert.equal(dictated("Please ", " now", "check it", "").text, "Please check it now");
  assert.equal(dictated("Hello", "", "", ", world").text, "Hello, world");
  assert.deepEqual(dictated("", "", "", ""), { text: "", from: 0, to: 0 });
  assert.equal(dictated("ab", "cd", "", "").text, "abcd");
  assert.equal(appendHeard(appendHeard("", " One. "), "Two."), "One. Two.");
  assert.equal(closeWords(4003, "voice_unreachable"), "The voice service does not answer.");
  assert.equal(closeWords(1006, ""), "The connection broke.");
});

/** The worklet as the browser runs it, fed blocks of 128 samples of a sine. */
function resample(rate: number, hertz: number, seconds = 0.5): Int16Array {
  const out: number[] = [];
  let Processor: any;
  class Base { port = { postMessage: (buffer: ArrayBuffer) => { assert.equal(buffer.byteLength, 1024); const view = new DataView(buffer); for (let i = 0; i < 512; i++) out.push(view.getInt16(i * 2, true)); } }; }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", readFileSync(new URL("../../../static/chat-voice-worklet.js", import.meta.url), "utf8"))(Base, (_: string, made: any) => (Processor = made), rate);
  const processor = new Processor();
  for (let at = 0; at < rate * seconds; at += 128) processor.process([[Float32Array.from({ length: 128 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hertz * (at + i)) / rate))]]);
  return Int16Array.from(out);
}
const peak = (samples: Int16Array) => Math.max(...samples.slice(200).map(Math.abs)) / 32767;

test("brings every rate to 16 kHz, keeps speech and removes what would fold back", () => {
  for (const rate of [16000, 44100, 48000]) {
    const out = resample(rate, 1000);
    assert.ok(Math.abs(out.length - 8000) <= 512, `${rate}: ${out.length}`);
    assert.ok(Math.abs(peak(out) - 0.5) < 0.02, `${rate}: ${peak(out)}`);
    // 1000 Hz crosses zero 2000 times a second.
    let crossings = 0;
    for (let i = 1; i < out.length; i++) if ((out[i - 1]! < 0) !== (out[i]! < 0)) crossings++;
    assert.ok(Math.abs(crossings / (out.length / 16000) - 2000) < 20, `${rate}: ${crossings}`);
  }
  assert.ok(peak(resample(48000, 12000)) < 0.02);
});
