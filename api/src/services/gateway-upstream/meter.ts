/**
 * Credit metering of the upstream forward, beside the client stream:
 *
 *  - `meterTap` is a pass-through stage in the committed answer's pipeline.
 *    Every byte goes to the client unchanged; a copy goes to a `UsageReader`
 *    (through a decompressor when the provider compressed the answer, since
 *    `accept-encoding` is forwarded). When the answer ends, or the client
 *    goes away, the usage read so far is priced and handed to `done`. The tap
 *    never throws, never delays a chunk on the reader, and keeps at most the
 *    reader's caps in memory.
 *  - `peekErrorBody` reads a small provider error body so the forward can
 *    recognise a used-up credit, and returns a stream that replays the same
 *    bytes for the client when the answer is committed after all.
 *
 * Only answers of keys with a monthly credit are tapped.
 */
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import type { IncomingHttpHeaders } from 'node:http';
import { priceUsage, type CreditProvider } from '../provider-credit/pricing.js';
import { UsageReader, meteredUsage, usageFromLength, usageKind } from '../provider-credit/usage.js';
import type { SpendObservation } from './telemetry.js';

type Headers = IncomingHttpHeaders | Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

type Decoder = zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;

/** A decompressor for the answer's `content-encoding`; null for identity; undefined when unsupported. */
function decoderFor(encoding: string | undefined): Decoder | null | undefined {
  const value = (encoding ?? '').trim().toLowerCase();
  if (!value || value === 'identity') return null;
  if (value === 'gzip' || value === 'x-gzip') return zlib.createGunzip();
  if (value === 'deflate') return zlib.createInflate();
  if (value === 'br') return zlib.createBrotliDecompress();
  const zstd = (zlib as unknown as { createZstdDecompress?: () => Decoder }).createZstdDecompress;
  if (value === 'zstd' && zstd) return zstd();
  return undefined;
}

/**
 * A pass-through stage that meters one committed answer, or null when there is
 * nothing to tap (a non-2xx answer, or a body that cannot carry usage). For a
 * metered path (`meteredPath`) an answer whose usage cannot be read is still
 * reported, as unmetered, so the spend is never silently low.
 */
export function meterTap(
  provider: CreditProvider,
  response: { statusCode: number; headers: Headers },
  meteredPath: boolean,
  done: (observed: SpendObservation) => void,
  requestBytes = 0,
): Transform | null {
  if (response.statusCode < 200 || response.statusCode >= 300) return null;
  const unmetered = () => {
    if (meteredPath) done({ micros: 0, unmetered: true });
  };
  const kind = usageKind(header(response.headers, 'content-type'));
  const decoder = kind ? decoderFor(header(response.headers, 'content-encoding')) : undefined;
  if (!kind || decoder === undefined) {
    unmetered();
    return null;
  }
  const reader = new UsageReader(kind);
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    try {
      const read = reader.finish();
      const silent = read || !meteredPath ? null : reader.streamedWithoutUsage();
      if (!read && !silent) return unmetered();
      const priced = priceUsage(provider, meteredUsage(provider, read ?? { ...silent!, usage: usageFromLength(requestBytes, reader.answerChars) }));
      done({
        micros: priced.micros,
        unpricedModel: priced.known ? null : (priced.model ?? 'unknown model'),
        // Counted from its length only: the spend stays marked as a lower bound.
        ...(silent ? { unmetered: true } : {}),
      });
    } catch {
      unmetered();
    }
  };
  if (decoder) {
    decoder.on('data', (chunk: Buffer) => reader.feed(chunk));
    decoder.on('end', settle);
    decoder.on('error', settle);
    decoder.on('close', settle);
  }
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    if (!decoder) return settle();
    try {
      decoder.end();
    } catch {
      settle();
    }
  };
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        if (decoder) decoder.write(chunk);
        else reader.feed(chunk);
      } catch {
        /* the copy is best-effort; the client's bytes are not */
      }
      callback(null, chunk);
    },
    flush(callback) {
      end();
      callback();
    },
  });
  // A client that went away still cost what the provider generated so far.
  tap.on('close', end);
  return tap;
}

/** Largest error body read to recognise a used-up credit. */
export const PEEK_CAP = 64 * 1024;

/**
 * Read up to `PEEK_CAP` bytes of an error answer. Returns the decoded text
 * (null when the body is larger or cannot be decoded) and a stream that
 * yields every byte of the original body, the read ones first.
 */
export async function peekErrorBody(
  body: Readable,
  headers: Headers,
): Promise<{ text: string | null; stream: Readable }> {
  const declared = Number(header(headers, 'content-length'));
  if (Number.isFinite(declared) && declared > PEEK_CAP) return { text: null, stream: body };
  const chunks: Buffer[] = [];
  let size = 0;
  let complete = true;
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = Buffer.from(next.value as Uint8Array);
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > PEEK_CAP) {
        complete = false;
        break;
      }
    }
  } catch {
    complete = false;
  }
  async function* replay() {
    for (const chunk of chunks) yield chunk;
    if (!complete) {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value as Uint8Array;
      }
    }
  }
  const stream = Readable.from(replay(), { objectMode: false });
  if (!complete) return { text: null, stream };
  try {
    const raw = Buffer.concat(chunks);
    const encoding = (header(headers, 'content-encoding') ?? '').trim().toLowerCase();
    const options = { maxOutputLength: 4 * PEEK_CAP };
    const decoded =
      !encoding || encoding === 'identity'
        ? raw
        : encoding === 'gzip' || encoding === 'x-gzip'
          ? zlib.gunzipSync(raw, options)
          : encoding === 'deflate'
            ? zlib.inflateSync(raw, options)
            : encoding === 'br'
              ? zlib.brotliDecompressSync(raw, options)
              : null;
    return { text: decoded ? decoded.toString('utf8') : null, stream };
  } catch {
    return { text: null, stream };
  }
}
