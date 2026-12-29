/**
 * Plays the phone of docs/calls.md against a running server: waits for a call, answers it, says one recorded
 * sentence whenever the agent is done, and prints how long each answer took.
 *
 *   IRIS_URL=https://iris.example IRIS_DEVICE_TOKEN=… npx tsx scripts/verify-call.ts sentence.wav [rounds]
 *
 * The token is that of a paired device (64 hex digits). It rings only while the account has a phone that can be
 * called, because agents see no call tools otherwise. The recording: any WAV with 16-bit mono sound at 16 kHz.
 */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';

const { IRIS_URL, IRIS_DEVICE_TOKEN } = process.env, [file, rounds = '3'] = process.argv.slice(2);
if (!IRIS_URL || !IRIS_DEVICE_TOKEN || !file) throw new Error('Set IRIS_URL and IRIS_DEVICE_TOKEN, and name a WAV file');
const headers = { authorization: `Bearer ${IRIS_DEVICE_TOKEN}` }, base = `${IRIS_URL.replace(/\/+$/, '')}/companion/v1/calls`;
const wav = readFileSync(file), at = wav.indexOf('data'), speech = wav.subarray(at + 8), FRAME = 1024;
const log = (text: string) => process.stdout.write(`${text}\n`);

log('Waiting for a call …');
async function ringing(): Promise<{ call_id: string; agent_name: string; reason: string }> {
  for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(1000)) {
    const answer = await fetch(`${base}/current`, { headers });
    if (!answer.ok) throw new Error(`GET /calls/current: HTTP ${answer.status}`);
    const { call } = (await answer.json()) as { call: Awaited<ReturnType<typeof ringing>> | null };
    if (call) return call;
  }
  throw new Error('Nobody called');
}
const call = await ringing();
log(`${call.agent_name} calls: ${call.reason}`);

const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/${call.call_id}/audio`, { headers });
const waits: number[] = [], playing: NodeJS.Timeout[] = [];
let sending: Buffer = Buffer.alloc(0), spokenAt = 0, understoodAt = 0, playUntil = 0, header: { id: number; rate: number; text: string } | undefined;
/** The microphone never stops: speech while there is some, silence otherwise. */
const microphone = setInterval(() => {
  if (socket.readyState !== WebSocket.OPEN) return;
  const frame = sending.length >= FRAME ? sending.subarray(0, FRAME) : Buffer.alloc(FRAME);
  if (sending.length >= FRAME && (sending = sending.subarray(FRAME)).length < FRAME) spokenAt = Date.now();
  socket.send(frame, { binary: true });
}, 32);

socket.on('message', (data: Buffer, binary) => {
  if (binary) {
    const piece = header!, start = Math.max(Date.now(), playUntil);
    if (spokenAt && understoodAt) {
      waits.push(Date.now() - spokenAt);
      log(`  first sound after ${((Date.now() - spokenAt) / 1000).toFixed(1)} s, ${((Date.now() - understoodAt) / 1000).toFixed(1)} s of it the agent and its voice`);
      spokenAt = understoodAt = 0;
    }
    playUntil = start + (data.length / 2 / piece.rate) * 1000;
    playing.push(setTimeout(() => socket.send(JSON.stringify({ type: 'played', id: piece.id })), playUntil - Date.now()));
    return log(`  ${call.agent_name}: ${piece.text}`);
  }
  const event = JSON.parse(data.toString()) as { type: string; id: number; rate: number; text: string; final: boolean; listens: boolean; reason: string };
  if (event.type === 'audio') header = event;
  if (event.type === 'heard' && event.final) {
    understoodAt = Date.now();
    log(`  understood: ${event.text}`);
  }
  if (event.type === 'end' && !spokenAt) {
    if (waits.length >= Number(rounds)) return socket.send(JSON.stringify({ type: 'hangup' }));
    sending = Buffer.from(speech);
  }
  if (event.type === 'ended') log(`Over: ${event.reason}`);
});
await new Promise<void>((resolve, reject) => socket.on('close', () => resolve()).on('error', reject));
clearInterval(microphone);
playing.forEach(clearTimeout);
if (!waits.length) throw new Error('No answer was measured');
const sorted = [...waits].sort((a, b) => a - b);
log(`Pause between the last word and the first sound: median ${(sorted[Math.floor(sorted.length / 2)]! / 1000).toFixed(1)} s over ${waits.length} answers`);
