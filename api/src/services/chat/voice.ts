/** The `chat-voice` sidecar (docs/chat.md, "Speaking"): raw sound and text over its socket, nothing else. */
import { request } from 'node:http';
import { WebSocket } from 'ws';
import type { Env } from '../../env.js';
import { ApiError, ConflictError } from '../../http/errors.js';

export interface VoiceState {
  /** `missing`: the models were never downloaded. */
  state: 'off' | 'unreachable' | 'missing' | 'downloading' | 'ready';
  bytes: number;
  done: number;
  error: string | null;
  voices: string[];
}
export const HEAR_RATE = 16_000;
const NOBODY: VoiceState = { state: 'unreachable', bytes: 0, done: 0, error: null, voices: [] };
/** A recording of 15 minutes takes about two. */
const HEAR_MS = 5 * 60_000;

export class ChatVoice {
  constructor(
    private readonly env: Pick<Env, 'CHAT_VOICE_SOCKET'>,
    private readonly enabled: () => boolean,
  ) {}

  async state(): Promise<VoiceState> {
    if (!this.enabled()) return { ...NOBODY, state: 'off' };
    return this.call('GET', '/health', undefined, 2000).then(({ body }) => view(body), () => NOBODY);
  }
  /** Downloads the models, once. */
  async prepare(): Promise<VoiceState> {
    if (!this.enabled()) return { ...NOBODY, state: 'off' };
    return view((await this.call('POST', '/prepare', undefined, 5000)).body);
  }
  /** What a recording says: 16-bit sound, one channel, 16 kHz. */
  async hear(sound: Buffer): Promise<string> {
    const { status, body } = await this.call('POST', '/hear', sound, HEAR_MS);
    if (status === 409) throw missing();
    if (status !== 200) throw unreachable();
    return (body as { text: string }).text;
  }
  async open(): Promise<WebSocket> {
    const { state } = await this.state();
    if (state === 'missing' || state === 'downloading') throw missing();
    if (state !== 'ready') throw unreachable();
    return new WebSocket(`ws+unix:${this.env.CHAT_VOICE_SOCKET}:/session`, { maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  }

  private call(method: string, path: string, sound: Buffer | undefined, timeout: number): Promise<{ status: number; body: unknown }> {
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const call = request({ socketPath: this.env.CHAT_VOICE_SOCKET, method, path, signal: AbortSignal.timeout(timeout), headers: { host: 'chat-voice', 'content-length': sound?.length ?? 0 } }, (response) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('error', reject);
        response.on('end', () => {
          try {
            const text = Buffer.concat(parts).toString('utf8');
            resolve({ status: response.statusCode ?? 0, body: response.statusCode === 200 ? JSON.parse(text) : null });
          } catch (error) {
            reject(error as Error);
          }
        });
      });
      call.on('error', reject);
      call.end(sound);
    }).catch(() => {
      throw unreachable();
    });
  }
}
const missing = () => new ConflictError('Speaking is not set up yet', 'voice_missing');
const unreachable = () => new ApiError('The voice service does not answer', { status: 503, code: 'voice_unreachable' });
function view(body: unknown): VoiceState {
  const { state, bytes, done, error, voices } = body as VoiceState;
  return { state, bytes, done, error: error || null, voices };
}
