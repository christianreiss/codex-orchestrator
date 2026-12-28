/** The `chat-sandbox` sidecar (docs/chat.md, "Files and code"): one JSON line and the bytes of the files, both ways. */
import { request } from 'node:http';
import type { Env } from '../../env.js';
import { ApiError } from '../../http/errors.js';

export interface SandboxFile {
  name: string;
  bytes: Buffer;
}
export interface RunResult {
  exit_code: number;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  skipped: string[];
}
export interface Sheet {
  name: string;
  rows: string[][];
  more: boolean;
}
type Answer<T> = T & { error?: string; detail?: string; output: SandboxFile[] };

/** What the sandbox takes at once; the oldest files of a large conversation stay out. */
export const WORKSPACE_BYTES = 300 * 1024 * 1024;
const TIMEOUT_MS = 200_000;
const MAX_ANSWER = 110 * 1024 * 1024;

export class ChatSandbox {
  private health: { until: number; ok: Promise<boolean> } | undefined;
  constructor(private readonly env: Pick<Env, 'CHAT_SANDBOX_SOCKET'>) {}

  available(): Promise<boolean> {
    if (!this.health || this.health.until < Date.now()) {
      const ok = this.send('GET', '/health', [], AbortSignal.timeout(2000)).then((raw) => raw.includes('"ok": true'), () => false);
      this.health = { until: Date.now() + 15_000, ok };
    }
    return this.health.ok;
  }
  private send(method: string, path: string, body: Buffer[], signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const length = body.reduce((sum, part) => sum + part.length, 0);
      const call = request({ socketPath: this.env.CHAT_SANDBOX_SOCKET, method, path, signal, headers: { host: 'chat-sandbox', 'content-length': length } }, (response) => {
        const parts: Buffer[] = [];
        let size = 0;
        response.on('data', (part: Buffer) => {
          size += part.length;
          if (size > MAX_ANSWER) call.destroy(new Error('The sandbox sent too much'));
          else parts.push(part);
        });
        response.on('end', () => resolve(Buffer.concat(parts)));
        response.on('error', reject);
      });
      call.on('error', reject);
      for (const part of body) call.write(part);
      call.end();
    });
  }
  private async job<T>(kind: string, head: object, files: readonly SandboxFile[], signal?: AbortSignal): Promise<Answer<T>> {
    const line = JSON.stringify({ ...head, files: files.map((file) => ({ name: file.name, size: file.bytes.length })) });
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    const raw = await this.send('POST', `/${kind}`, [Buffer.from(`${line}\n`), ...files.map((file) => file.bytes)], signal ? AbortSignal.any([signal, limit]) : limit).catch((error) => {
      if (signal?.aborted) throw error;
      this.health = undefined;
      throw new ApiError('The sandbox does not answer', { status: 503, code: 'sandbox_unreachable' });
    });
    const end = raw.indexOf(10);
    const { files: sizes, ...meta } = JSON.parse(raw.subarray(0, end).toString('utf8')) as T & { error?: string; files: Array<{ name: string; size: number }> };
    if (meta.error === 'sandbox_busy') throw new ApiError('The sandbox is busy; try again in a moment', { status: 503, code: 'sandbox_busy' });
    let at = end + 1;
    const output = sizes.map(({ name, size }) => ({ name, bytes: raw.subarray(at, (at += size)) }));
    return { ...(meta as T), output };
  }

  run(language: string, code: string, files: readonly SandboxFile[], signal: AbortSignal): Promise<Answer<RunResult>> {
    return this.job('run', { language, code }, files, signal);
  }
  /** Null when the file has no text the sandbox can take out. */
  async read(file: SandboxFile): Promise<{ text: string; truncated: boolean } | null> {
    const answer = await this.job<{ text: string; truncated: boolean }>('read', {}, [file]);
    return answer.error ? null : { text: answer.text, truncated: answer.truncated };
  }
  async sheets(file: SandboxFile): Promise<Sheet[] | null> {
    const answer = await this.job<{ sheets: Sheet[] }>('sheets', {}, [file]);
    return answer.error ? null : answer.sheets;
  }
  /** At most ten pages at a time, as PNG. */
  async pages(file: SandboxFile, first: number, last: number): Promise<{ count: number; pages: Array<{ page: number; bytes: Buffer }> } | null> {
    const answer = await this.job<{ count: number }>('pages', { first, last }, [file]);
    return answer.error ? null : { count: answer.count, pages: answer.output.map((page) => ({ page: Number.parseInt(page.name, 10), bytes: page.bytes })) };
  }
  /** A recording as 16-bit sound, one channel, 16 kHz; null when it is none. */
  async sound(file: SandboxFile): Promise<Buffer | 'too_long' | null> {
    const answer = await this.job<{ too_long?: boolean }>('sound', {}, [file]);
    return answer.too_long ? 'too_long' : (answer.output[0]?.bytes ?? null);
  }
  /** Markdown as a Word document or PDF; null when it could not be converted. */
  async export(markdown: string, format: 'docx' | 'pdf'): Promise<Buffer | null> {
    const answer = await this.job('export', { format }, [{ name: 'text.md', bytes: Buffer.from(markdown) }]);
    return answer.output[0]?.bytes ?? null;
  }
  build(kind: 'react' | 'mermaid', source: string): Promise<{ html?: string; error?: string }> {
    return this.job('build', { kind }, [{ name: kind === 'react' ? 'App.tsx' : 'drawing.mmd', bytes: Buffer.from(source) }]);
  }
}
