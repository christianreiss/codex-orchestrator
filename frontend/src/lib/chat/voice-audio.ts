/** The sound of speaking: the microphone at 16 kHz, and pieces of speech one after the other on the loudspeaker. */

const WORKLET = "/admin/chat-voice-worklet.js";
const FADE = 0.05;

/** Why there is no microphone, in words. */
export function microphoneWords(cause: unknown): string {
  const name = cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone is blocked. Allow it for this site in the browser’s settings.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "InsecureError") return "The microphone needs a secure (https) address.";
  return "The microphone could not be started.";
}

/** Call in a click, before anything is awaited: Safari starts no sound later. */
export function audioContext(): AudioContext {
  const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const context = new Context();
  void context.resume();
  return context;
}

export async function openMicrophone(context: AudioContext, onSound: (samples: ArrayBuffer) => void, onLost: () => void): Promise<() => void> {
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("insecure"), { name: "InsecureError" });
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const release = () => stream.getTracks().forEach((track) => { track.onended = null; track.stop(); });
  try {
    await context.audioWorklet.addModule(WORKLET);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "chat-downsampler", { channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onSound(event.data);
    // A node that leads nowhere is not run: it goes to the output, silent.
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(node).connect(silent).connect(context.destination);
    stream.getAudioTracks().forEach((track) => (track.onended = onLost));
    return () => { node.port.onmessage = null; source.disconnect(); node.disconnect(); silent.disconnect(); release(); };
  } catch (cause) {
    release();
    throw cause;
  }
}

interface Piece { id: number; buffer: AudioBuffer; offset: number; at: number; source?: AudioBufferSourceNode }

export class Player {
  private pieces: Piece[] = [];
  private next = 0;
  private paused = false;
  private readonly gain: GainNode;
  private readonly context: AudioContext;
  private readonly onStart: (id: number) => void;
  private readonly onEnd: (id: number) => void;

  constructor(context: AudioContext, onStart: (id: number) => void, onEnd: (id: number) => void) {
    this.context = context;
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.gain = context.createGain();
    this.gain.connect(context.destination);
  }

  play(id: number, rate: number, samples: ArrayBuffer): void {
    const view = new DataView(samples);
    const length = Math.floor(samples.byteLength / 2);
    const buffer = this.context.createBuffer(1, Math.max(length, 1), rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = view.getInt16(i * 2, true) / 32768;
    const piece: Piece = { id, buffer, offset: 0, at: 0 };
    this.pieces.push(piece);
    if (!this.paused) this.schedule(piece);
  }

  private schedule(piece: Piece): void {
    const source = this.context.createBufferSource();
    source.buffer = piece.buffer;
    source.connect(this.gain);
    piece.at = Math.max(this.context.currentTime, this.next);
    piece.source = source;
    this.next = piece.at + Math.max(0, piece.buffer.duration - piece.offset);
    source.onended = () => {
      // Stopped by a pause or a drop: that is not the end of the piece.
      if (piece.source !== source) return;
      this.pieces = this.pieces.filter((other) => other !== piece);
      this.onEnd(piece.id);
      if (this.pieces[0]) this.onStart(this.pieces[0].id);
    };
    source.start(piece.at, Math.min(piece.offset, piece.buffer.duration));
    if (this.pieces[0] === piece) this.onStart(piece.id);
  }

  private halt(when: number): void {
    for (const piece of this.pieces) {
      const source = piece.source;
      piece.source = undefined;
      source?.stop(when);
    }
    this.next = 0;
  }
  private fade(from: number, to: number): void {
    const now = this.context.currentTime;
    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setValueAtTime(from, now);
    this.gain.gain.linearRampToValueAtTime(to, now + FADE);
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.fade(1, 0);
    const until = this.context.currentTime + FADE;
    for (const piece of this.pieces) if (piece.source) piece.offset += Math.max(0, Math.min(until - piece.at, piece.buffer.duration - piece.offset));
    this.halt(until);
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.fade(0, 1);
    for (const piece of this.pieces) this.schedule(piece);
  }
  drop(): void {
    this.halt(this.context.currentTime);
    this.pieces = [];
    this.paused = false;
    this.fade(1, 1);
  }
}
