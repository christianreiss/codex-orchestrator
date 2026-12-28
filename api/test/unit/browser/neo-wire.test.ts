import { describe, expect, it, vi } from 'vitest';
import { sameOrigin } from '../../../src/routes/admin/browser/display.js';
import { parseCa, parseRemoteUrl } from '../../../src/services/browser/config.js';
import { parseRpcBody, readReply, unreachableReason, type NeoReply } from '../../../src/services/browser/neo-client.js';
import { MAX_INLINE_IMAGE_BYTES, replyContent } from '../../../src/services/browser/reply.js';
import { BrowserRuns, MAX_KEPT_BYTES, MAX_RUNNING } from '../../../src/services/browser/runs.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const reply = (value: unknown, text: string[] = [JSON.stringify(value)]): NeoReply => ({ neoRunId: 'r1', status: 'ok', effects: 'none', text, value, error: null });
const sinks = () => ({ blob: vi.fn(async () => PNG), store: vi.fn(async () => ({ transfer_id: 't1', expires_at: 'later' })) });

describe('Neo answers', () => {
  it('reads the last complete event of a stream and skips keep-alives', () => {
    const body = ': ping\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n: ping\n\n';
    expect(parseRpcBody('text/event-stream', body)).toMatchObject({ result: { content: [] } });
    expect(parseRpcBody('application/json', '{"error":{"message":"no"}}')).toMatchObject({ error: { message: 'no' } });
    expect(parseRpcBody('text/event-stream', 'data: {"cut')).toBeNull();
  });

  it('keeps an error of the script apart from a refusal of the call', () => {
    const failed = readReply({ result: { isError: true, content: [{ type: 'text', text: 'script / script_error: broken' }], structuredContent: { error: { code: 'script_error', message: 'broken', owner: 'script', retryable: true } }, _meta: { 'com.browseros.neo/run': { id: 'n1', effects: 'none' } } } });
    expect(failed).toMatchObject({ status: 'error', neoRunId: 'n1', error: { code: 'script_error' }, text: ['script / script_error: broken'] });
    expect(readReply({ error: { message: 'bad call' } })).toMatchObject({ status: 'error', error: { code: 'refused', message: 'bad call' } });
  });

  it('names why a browser is out of reach', () => {
    expect(unreachableReason({ code: 'ENOENT' })).toBe('not_running');
    expect(unreachableReason({ cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } })).toBe('certificate');
    expect(unreachableReason({ errors: [{ code: 'ECONNREFUSED' }] })).toBe('unreachable');
  });
});

describe('results for the model', () => {
  it('hands Neo\'s own text on when the result holds no bytes', async () => {
    const out = sinks();
    const page = '- text: Hi\n- button "Go" [ref=e1]';
    expect(await replyContent(reply(page, [`${JSON.stringify(page)}\nTip: …`]), out)).toEqual([{ type: 'text', text: `${page}\nTip: …` }]);
    expect(await replyContent(reply({ n: 1 }), out)).toEqual([{ type: 'text', text: '{"n":1}' }]);
    expect(out.store).not.toHaveBeenCalled();
  });

  it('turns a screenshot into a picture and leaves no base64 in the text', async () => {
    const base64 = PNG.toString('base64');
    const content = await replyContent(reply({ shot: { $neo: 'bytes', base64 }, n: 1 }), sinks());
    expect(content).toEqual([{ type: 'text', text: '{"shot":"[image 1]","n":1}' }, { type: 'image', data: base64, mimeType: 'image/png' }]);
  });

  it('puts a PDF and an oversized picture into the transfer pool', async () => {
    const out = sinks();
    const pdf = Buffer.from('%PDF-1.7 …').toString('base64');
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_INLINE_IMAGE_BYTES)]);
    out.blob.mockResolvedValue(big);
    const content = await replyContent(reply([{ $neo: 'bytes', base64: pdf }, { $neo: 'blob', id: 'b0', size: big.length }]), out);
    expect(content).toHaveLength(1);
    expect(out.store.mock.calls.map((call) => (call as unknown[]).slice(0, 2))).toEqual([['browser-1.pdf', 'application/pdf'], ['browser-2.png', 'image/png']]);
    expect(JSON.parse((content[0] as { text: string }).text)[0]).toMatchObject({ transfer_id: 't1', mime_type: 'application/pdf' });
  });
});

describe('runs in memory', () => {
  const ok = { status: 'ok' as const, content: [] };
  it('runs one script per task and a bounded number in all', async () => {
    const runs = new BrowserRuns();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const first = runs.start('r0', 't0', async () => { await gate; return ok; });
    expect(() => runs.start('r1', 't0', async () => ok)).toThrowError(expect.objectContaining({ code: 'browser_task_busy', extra: { run_id: 'r0' } }));
    for (let i = 1; i < MAX_RUNNING; i += 1) runs.start(`x${i}`, `t${i}`, async () => { await gate; return ok; });
    expect(() => runs.start('y', 'other', async () => ok)).toThrowError(expect.objectContaining({ code: 'browser_busy' }));
    await runs.wait(first, 0.01);
    expect(first.result).toBeNull();
    finish();
    await runs.wait(first, 5);
    expect(first.result).toEqual(ok);
    expect(runs.running()).toHaveLength(0);
  });
});

describe('memory of finished runs', () => {
  it('drops the oldest results once all of them together get too large', async () => {
    const runs = new BrowserRuns();
    const big = { status: 'ok' as const, content: [{ type: 'image' as const, data: 'x'.repeat(MAX_KEPT_BYTES * 0.4), mimeType: 'image/png' }] };
    for (const id of ['a', 'b', 'c']) {
      await runs.wait(runs.start(id, id, async () => big), 5);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect([runs.get('a'), runs.get('b')?.id, runs.get('c')?.id]).toEqual([null, 'b', 'c']);
  });
});

describe('where a browser may be', () => {
  it('takes https addresses only, because the token travels with them', () => {
    expect(parseRemoteUrl(' https://neo.example.org/base/ ')).toBe('https://neo.example.org/base');
    for (const bad of ['http://neo.example.org', 'https://u:p@neo.example.org', 'https://neo.example.org/?a=1', 'neo.example.org'])
      expect(() => parseRemoteUrl(bad)).toThrow();
  });
  it('refuses a certificate it cannot read', () => {
    expect(() => parseCa('hello')).toThrow(/PEM/);
    expect(() => parseCa('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')).toThrow(/cannot be read/);
  });
  it('opens the screen only for the console\'s own origin', () => {
    expect(sameOrigin('https://iris.example.org', 'iris.example.org', undefined)).toBe(true);
    expect(sameOrigin('https://iris.example.org', '127.0.0.1:8488', 'https://iris.example.org/')).toBe(true);
    expect(sameOrigin('https://evil.example', 'iris.example.org', 'https://iris.example.org')).toBe(false);
    expect(sameOrigin(undefined, 'iris.example.org', 'https://iris.example.org')).toBe(false);
    expect(sameOrigin('null', 'iris.example.org', undefined)).toBe(false);
  });
});
