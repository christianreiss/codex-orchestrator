/**
 * The one microphone and loudspeaker of the page: a talk, a dictation or a reading, never two. Starting one
 * stops the other; stopping releases microphone, sound, wake lock and socket.
 */
import { closeWords, emptyView, VoiceMachine, type VoiceMode, type VoiceView } from "#lib/chat/voice.ts";
import { audioContext, microphoneWords, openMicrophone, Player } from "#lib/chat/voice-audio.ts";

export interface VoiceRun extends VoiceView {
  mode: VoiceMode;
  /** The page it belongs to: leaving it stops it. */
  path: string;
  /** The answer that is read out. */
  message: string | null;
  /** Over: what is left to say is why. */
  broken: string | null;
  /** Dictation was told to stop and waits for the last words. */
  finishing: boolean;
}
export const voice = $state({ run: null as VoiceRun | null });

interface Options {
  mode: VoiceMode;
  path: string;
  message?: string;
  /**
   * The first message of the socket; asked once the microphone is granted. `move` says that the page goes on
   * to another address (a new conversation got its own) and answers false when this was stopped meanwhile.
   */
  start: (move: (path: string) => boolean) => object | Promise<object>;
  words?: (text: string, final: boolean) => void;
  answer?: (runId: string) => void;
  /** Ended by itself (dictation finished, reading over) or broke; `problem` says why. */
  ended?: (problem: string | null) => void;
}

/** `hangUp` lets the microphone go and keeps the socket for the last words. */
let current: { release: () => void; hangUp: () => void; machine: VoiceMachine; retry: () => void } | null = null;

export function stopVoice(): void {
  current?.release();
  current = null;
  voice.run = null;
}
export const muteVoice = (muted: boolean) => current?.machine.mute(muted);
export const interruptVoice = () => current?.machine.interrupt();
export const retryVoice = () => current?.retry();

/** No last word comes from a connection that hangs. */
const FINISH_MS = 20_000;
export function finishVoice(): void {
  const run = voice.run;
  if (!run || run.finishing) return;
  if (run.broken) return stopVoice();
  run.finishing = true;
  current?.machine.finish();
  current?.hangUp();
}

/** Call from a click: the sound starts before anything is awaited. */
export function startVoice(options: Options): void {
  stopVoice();
  const context = audioContext();
  let socket: WebSocket | null = null;
  let closeMicrophone: (() => void) | null = null;
  let lock: WakeLockSentinel | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const run: VoiceRun = { ...emptyView(), mode: options.mode, path: options.path, message: options.message ?? null, broken: null, finishing: false };
  voice.run = run;
  const mine = () => !over && voice.run !== null;

  const silence = () => {
    closeMicrophone?.();
    closeMicrophone = null;
  };
  function release() {
    if (over) return;
    over = true;
    clearTimeout(timer);
    silence();
    socket?.close(1000);
    void lock?.release().catch(() => {});
    player.drop();
    void context.close().catch(() => {});
    window.removeEventListener("pagehide", stopVoice);
    document.removeEventListener("visibilitychange", awake);
  }
  function end(problem: string | null) {
    if (!mine()) return;
    // A talk stays to say what happened and offers another try; the others just end.
    if (problem && options.mode === "talk") {
      release();
      voice.run!.broken = problem;
      return;
    }
    stopVoice();
    options.ended?.(problem);
  }
  const awake = () => {
    if (options.mode !== "talk" || over || document.visibilityState !== "visible") return;
    void navigator.wakeLock?.request("screen").then((held) => { if (over) void held.release(); else lock = held; }).catch(() => {});
  };

  const machine = new VoiceMachine(options.mode, {
    send: (message) => { if (socket?.readyState === WebSocket.OPEN) socket.send(message instanceof ArrayBuffer ? message : JSON.stringify(message)); else if (message instanceof ArrayBuffer) early.push(message); },
    play: (id, rate, samples) => player.play(id, rate, samples),
    pause: () => player.pause(),
    resume: () => player.resume(),
    drop: () => player.drop(),
    change: (view) => {
      if (!mine()) return;
      Object.assign(voice.run!, view);
      // A talk shows a failed answer and goes on; the others have nothing left to wait for.
      if (view.error && options.mode !== "talk") end(view.error);
    },
    words: options.words,
    answer: options.answer,
    done: () => end(null),
  });
  const player = new Player(context, (id) => machine.started(id), (id) => machine.ended(id));
  /** Said before the socket was open: sent right after `start`. */
  const early: ArrayBuffer[] = [];

  current = {
    machine,
    release,
    hangUp: () => {
      silence();
      timer = setTimeout(() => end(null), FINISH_MS);
    },
    retry: () => startVoice(options),
  };
  window.addEventListener("pagehide", stopVoice);
  document.addEventListener("visibilitychange", awake);

  void (async () => {
    if (options.mode !== "read") {
      try {
        const close = await openMicrophone(context, (samples) => machine.microphone(samples), () => end("The microphone was disconnected."));
        if (over || voice.run?.finishing) { close(); if (over) return; }
        else closeMicrophone = close;
      } catch (cause) {
        return end(microphoneWords(cause));
      }
    }
    let first: object;
    try {
      first = await options.start((path) => {
        if (over) return false;
        options.path = voice.run!.path = path;
        return true;
      });
    }
    catch (cause) { return end(cause instanceof Error ? cause.message : "Could not start"); }
    if (over) return;
    awake();
    socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/admin/chat/voice/session`);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      socket!.send(JSON.stringify(first));
      for (const samples of early.splice(0)) socket!.send(samples);
    };
    socket.onmessage = (event) => {
      if (over) return;
      if (typeof event.data === "string") machine.message(JSON.parse(event.data));
      else machine.sound(event.data as ArrayBuffer);
    };
    socket.onclose = (event) => end(closeWords(event.code, event.reason));
  })();
}
