/**
 * Files between the browser and the fleet's transfer pool.
 *
 * To the browser: the bundled container mounts `DATA_ROOT/browser/files`
 * read-only, so a file of any size becomes a path a script passes to
 * `setInputFiles`. A remote browser shares no disk; its files travel inside the
 * script, and Neo takes 4 MiB per call.
 *
 * From the browser: always into the transfer pool, which gives every file an
 * expiry and an owner.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { Host } from '../../db/schema.js';
import { ApiError, ForbiddenError, ValidationError } from '../../http/errors.js';
import { normalizeTransferName, type AgentTransfersService } from '../agent-transfers.js';
import { BINARY_CHUNK_BYTES } from '../agent-transfers/binary.js';
import { CONTAINER_FILES_DIR } from './config.js';

export const MAX_FILES = 8;
/** Base64 grows a file by a third, and the script needs room beside it. */
export const MAX_INLINE_FILES_BYTES = 2_500_000;
const DEFAULT_TTL_SECONDS = 3600;

const actorOf = (host: Host, label: string | null) => ({ kind: 'agent' as const, label: label ?? 'browser', hostId: host.id });

export class BrowserFiles {
  /** `incoming` lies inside the pool's own store, whose sweeper removes what a crash leaves there after an hour. */
  constructor(private readonly transfers: AgentTransfersService, private readonly dir: string, private readonly incoming: string) {}

  private async assertPool(): Promise<void> {
    if (!(await this.transfers.getEnabled())) throw new ForbiddenError('File Transfer is off for this fleet, so the browser cannot exchange files.', 'transfers_disabled');
  }

  /** The `files` object a script sees: a path for the bundled browser, a payload for a remote one. */
  async forScript(taskId: string, files: Record<string, string>, host: Host, agent: string | null, local: boolean): Promise<string> {
    const entries = Object.entries(files);
    if (!entries.length) return '';
    if (entries.length > MAX_FILES) throw new ValidationError(`At most ${MAX_FILES} files in one call`, { param: 'files' });
    await this.assertPool();
    const values: string[] = [];
    let inline = 0;
    for (const [key, id] of entries) {
      const { transfer, stream } = await this.transfers.openDownload(id, actorOf(host, agent));
      const name = normalizeTransferName(transfer.name);
      if (local) {
        // A folder per file keeps the real name, which the website sees.
        const folder = randomUUID();
        const target = join(this.dir, taskId, folder);
        await mkdir(target, { recursive: true, mode: 0o750 });
        await pipeline(stream, createWriteStream(join(target, name), { mode: 0o640 }));
        // mkdir and open obey the umask; the container reads through the group.
        // The folder itself is only passable: the browser opens a path it was given, but cannot list the others.
        await Promise.all([chmod(this.dir, 0o710), chmod(join(this.dir, taskId), 0o710), chmod(target, 0o710), chmod(join(target, name), 0o640)]);
        values.push(`${JSON.stringify(key)}:${JSON.stringify(`${CONTAINER_FILES_DIR}/${taskId}/${folder}/${name}`)}`);
        continue;
      }
      inline += transfer.size_bytes;
      if (inline > MAX_INLINE_FILES_BYTES) {
        stream.destroy();
        throw new ApiError('This browser runs on its own machine and takes at most 2.5 MB of files per call', { status: 413, code: 'browser_files_too_large', type: 'invalid_request_error' });
      }
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      values.push(`${JSON.stringify(key)}:{name:${JSON.stringify(name)},mimeType:${JSON.stringify(transfer.mime_type ?? 'application/octet-stream')},buffer:Buffer.from(${JSON.stringify(Buffer.concat(chunks).toString('base64'))},'base64')}`);
    }
    // On the script's first line, so its own line numbers stay right.
    return `const files={${values.join(',')}};`;
  }

  private async seal(host: Host, agent: string | null, input: { name: string; mime: string; size: number; sha256: string; ttlSeconds?: number }, slice: (offset: number, length: number) => AsyncIterable<Buffer>) {
    const id = randomUUID();
    await this.transfers.createBinary({
      id, name: input.name, size_bytes: input.size, content_sha256: input.sha256, ttl_seconds: input.ttlSeconds ?? DEFAULT_TTL_SECONDS,
      mime_type: input.mime, description: 'From the built-in browser', ...(agent ? { username: agent } : {}),
    }, host);
    for (let offset = 0; offset < input.size; offset += BINARY_CHUNK_BYTES) {
      const length = Math.min(BINARY_CHUNK_BYTES, input.size - offset);
      await this.transfers.appendBinary(id, offset, length, slice(offset, length), host);
    }
    const sealed = await this.transfers.sealBinary(id, host);
    return { transfer_id: id, name: sealed.name, size_bytes: input.size, content_sha256: input.sha256, expires_at: sealed.expires_at };
  }

  /** Null when the pool is off: a picture that found no place must not fail the whole run. */
  async storeBytes(name: string, mime: string, bytes: Buffer, host: Host, agent: string | null) {
    if (!(await this.transfers.getEnabled())) return null;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return this.seal(host, agent, { name, mime, size: bytes.length, sha256 }, async function* (offset, length) {
      yield bytes.subarray(offset, offset + length);
    });
  }

  async storeStream(name: string, stream: Readable, host: Host, agent: string | null, ttlSeconds?: number) {
    await this.assertPool();
    await mkdir(this.incoming, { recursive: true, mode: 0o700 });
    const path = join(this.incoming, randomUUID());
    try {
      const hash = createHash('sha256');
      const limit = (await this.transfers.getLimits()).max_file_bytes;
      let size = 0;
      await pipeline(stream, async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (limit > 0 && size > limit) throw new ValidationError('The file is larger than the fleet allows for one transfer');
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(path, { mode: 0o600 }));
      return await this.seal(host, agent, { name: normalizeTransferName(name), mime: 'application/octet-stream', size, sha256: hash.digest('hex'), ttlSeconds },
        (offset, length) => createReadStream(path, { start: offset, end: offset + length - 1 }) as AsyncIterable<Buffer>);
    } finally {
      await rm(path, { force: true });
    }
  }

  async drop(taskId: string): Promise<void> {
    await rm(join(this.dir, taskId), { recursive: true, force: true });
  }

  /** Folders of tasks that are gone, for example after a crash between two steps. */
  async dropExcept(open: ReadonlySet<string>): Promise<void> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      if (open.has(name)) continue;
      const info = await stat(join(this.dir, name)).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 3_600_000) await this.drop(name);
    }
  }
}
