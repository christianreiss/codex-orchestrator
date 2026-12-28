/**
 * The page's side of the speaking socket (docs/chat.md, "Speaking"): what each message does to the state, the
 * loudspeaker and the microphone. No DOM and no sound here; both are handed in.
 */
export type VoiceMode = "talk" | "dictate" | "read";
export type Phase = "connecting" | "listening" | "thinking" | "speaking";
export interface VoiceView {
  phase: Phase;
  muted: boolean;
  /** The last words understood; they may still change until `final`. */
  heard: string;
  /** The sentence on the loudspeaker. */
  saying: string;
  error: string | null;
}
export const emptyView = (): VoiceView => ({ phase: "connecting", muted: false, heard: "", saying: "", error: null });

export interface Ports {
  send(message: object | ArrayBuffer): void;
  play(id: number, rate: number, samples: ArrayBuffer): void;
  pause(): void;
  resume(): void;
  drop(): void;
  change(view: VoiceView): void;
  /** An answer is being written. */
  answer?(runId: string): void;
  words?(text: string, final: boolean): void;
  /** Dictation has its last word, or the reading is over. */
  done?(): void;
}

export class VoiceMachine {
  view: VoiceView = emptyView();
  private header: { id: number; rate: number; text: string } | null = null;
  /** Sent to the loudspeaker and not yet played to the end. */
  private readonly pieces = new Map<number, string>();
  private ready = false;
  private finishing = false;
  private writing = false;

  private readonly mode: VoiceMode;
  private readonly ports: Ports;
  constructor(mode: VoiceMode, ports: Ports) {
    this.mode = mode;
    this.ports = ports;
  }

  private set(change: Partial<VoiceView>) {
    this.view = { ...this.view, ...change };
    this.ports.change(this.view);
  }
  private rest(): Phase {
    return this.writing ? "thinking" : "listening";
  }
  private drop() {
    this.pieces.clear();
    this.header = null;
    this.ports.drop();
  }

  message(event: any): void {
    switch (event?.type) {
      case "ready":
        this.ready = true;
        // Asked to finish while the models were still loading.
        if (this.finishing) this.ports.send({ type: "finish" });
        if (this.view.phase === "connecting" && this.mode !== "read") this.set({ phase: "listening" });
        break;
      case "speech":
        this.ports.pause();
        this.set({ phase: "listening" });
        break;
      case "resume":
        this.ports.resume();
        this.set({ phase: this.pieces.size ? "speaking" : this.rest() });
        break;
      case "heard":
        this.ports.words?.(event.text, !!event.final);
        this.set({ heard: event.text, error: null, ...(event.final && this.mode === "talk" ? { phase: "thinking" as const, saying: "" } : {}) });
        break;
      case "hush":
        this.drop();
        this.writing = false;
        this.set({ saying: "", ...(this.view.phase === "speaking" ? { phase: "listening" as const } : {}) });
        break;
      case "answer":
        this.writing = true;
        this.ports.answer?.(event.run_id);
        this.set({ phase: "thinking" });
        break;
      case "audio":
        this.header = { id: event.id, rate: event.rate, text: String(event.text ?? "") };
        break;
      case "end":
        this.writing = false;
        if (this.mode === "read") this.ports.done?.();
        else this.set({ phase: "listening", saying: "" });
        break;
      case "finished":
        this.ports.done?.();
        break;
      case "error":
        this.writing = false;
        this.set({ error: String(event.message ?? "The answer failed."), phase: this.pieces.size ? this.view.phase : "listening" });
        break;
    }
  }

  /** The binary message that follows `audio`. */
  sound(samples: ArrayBuffer): void {
    const next = this.header;
    this.header = null;
    if (!next) return;
    this.pieces.set(next.id, next.text);
    this.ports.play(next.id, next.rate, samples);
  }
  started(id: number): void {
    const text = this.pieces.get(id);
    if (text !== undefined) this.set({ phase: "speaking", saying: text });
  }
  /** Only a piece that was played to its end is reported; a dropped one is not known any more. */
  ended(id: number): void {
    if (!this.pieces.delete(id)) return;
    this.ports.send({ type: "played", id });
    if (!this.pieces.size && this.view.phase === "speaking") this.set({ phase: this.rest(), saying: "" });
  }

  microphone(samples: ArrayBuffer): void {
    if (this.finishing) return;
    // Muted it is silent, not away: a sentence that was just said still ends.
    this.ports.send(this.view.muted ? new ArrayBuffer(samples.byteLength) : samples);
  }
  mute(muted: boolean): void {
    this.set({ muted });
  }
  interrupt(): void {
    this.drop();
    this.writing = false;
    this.ports.send({ type: "hush" });
    this.set({ phase: "listening", saying: "" });
  }
  finish(): void {
    if (this.finishing) return;
    this.finishing = true;
    if (this.ready) this.ports.send({ type: "finish" });
  }
}

/** Why the socket closed, in words (docs/chat.md: 4001, 4003 with a code as the reason). */
export function closeWords(code: number, reason: string): string {
  if (code === 4001) return "You are signed out.";
  if (reason === "voice_missing") return "Speaking is not set up yet.";
  if (reason === "voice_unreachable") return "The voice service does not answer.";
  if (reason === "voice_off") return "Speaking was switched off.";
  return "The connection broke.";
}

// --- dictation --------------------------------------------------------------------

/** A space between two pieces of text where writing would have one. */
const joint = (left: string, right: string) => (left && right && !/[\s([{„“"'/-]$/u.test(left) && !/^[\s.,;:!?…)\]}]/u.test(right) ? " " : "");

/** The field while somebody dictates at the cursor: `from`–`to` is what may still change. */
export function dictated(before: string, after: string, final: string, interim: string): { text: string; from: number; to: number } {
  let text = before + joint(before, final) + final;
  const from = text.length + (interim ? joint(text, interim).length : 0);
  if (interim) text += joint(text, interim) + interim;
  const to = text.length;
  const spoken = final || interim;
  return { text: text + (spoken ? joint(text, after) : "") + after, from: interim ? from : to, to };
}
export const appendHeard = (final: string, next: string) => final + joint(final, next.trim()) + next.trim();

export const voiceLabel = (id: string) => (/^F\d+$/.test(id) ? `Female ${id.slice(1)}` : /^M\d+$/.test(id) ? `Male ${id.slice(1)}` : id);
