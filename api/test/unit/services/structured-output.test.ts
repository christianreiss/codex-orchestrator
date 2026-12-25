import { describe, expect, it, vi } from 'vitest';
import { chatFormat, checkJsonAnswer, messagesFormat, responsesFormat, runStructured } from '../../../src/services/gateway-emulated/structured-output.js';

const schema = {
  type: 'object',
  properties: { name: { type: 'string' }, size: { enum: ['s', 'l'] }, next: { anyOf: [{ $ref: '#' }, { type: 'null' }] }, tags: { type: 'array', items: { type: 'integer' } } },
  required: ['name', 'next'],
  additionalProperties: false,
};

describe('JSON output formats', () => {
  it('reads the format of each wire', () => {
    expect(chatFormat({ response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } })).toEqual({ schema });
    expect(responsesFormat({ text: { format: { type: 'json_schema', name: 'x', schema } } })).toEqual({ schema });
    expect(messagesFormat({ output_config: { effort: 'low', format: { type: 'json_schema', schema } } })).toEqual({ schema });
    expect(chatFormat({ response_format: { type: 'json_object' } })).toEqual({ schema: null });
    for (const none of [{}, { response_format: null }, { response_format: { type: 'text' } }]) expect(chatFormat(none)).toBeNull();
    for (const bad of ['json', { type: 'xml' }, { type: 'json_schema' }]) expect(() => chatFormat({ response_format: bad })).toThrow(/response_format/);
  });

  it.each([
    ['{"name":"a","next":null}', null],
    ['```json\n{"name":"a","next":{"name":"b","next":null}}\n```', null],
    ['{"name":"a","next":null,"tags":[1,2]}', null],
    ['Here you go: {"name":"a"}', 'valid JSON'],
    ['{"name":"a"}', '$.next is missing'],
    ['{"name":1,"next":null}', '$.name should be string'],
    ['{"name":"a","next":null,"size":"m"}', '$.size is not one of'],
    ['{"name":"a","next":null,"tags":[1,"2"]}', '$.tags[1] should be integer'],
    ['{"name":"a","next":null,"extra":1}', '$.extra is not in the schema'],
    ['{"name":"a","next":{"name":"b"}}', '$.next fits none'],
    ['[]', 'should be object'],
  ])('checks %s', (answer, problem) => {
    const checked = checkJsonAnswer({ schema }, answer);
    if (problem === null) expect(checked).toMatchObject({ ok: true, json: expect.stringMatching(/^\{.*\}$/) });
    else expect(checked).toMatchObject({ ok: false, problem: expect.stringContaining(problem) });
  });

  it('ends on a schema that only refers to itself', () => {
    const loop = { $ref: '#' };
    expect(checkJsonAnswer({ schema: loop }, '1')).toMatchObject({ ok: true });
  });

  it('corrects once, then fails instead of handing prose to a parser', async () => {
    const wire = { textOf: (r: string) => r, withText: (_: string, json: string) => json, merge: (_: string, second: string) => second };
    const attempt = vi.fn().mockResolvedValueOnce('sure!').mockResolvedValueOnce('{"a":1}');
    expect(await runStructured({ schema: null }, attempt, wire)).toBe('{"a":1}');
    expect(attempt.mock.calls[0]![0]).toContain('single JSON value');
    expect(attempt.mock.calls[1]![0]).toContain('not valid JSON');
    await expect(runStructured({ schema: null }, async () => 'no', wire)).rejects.toMatchObject({ status: 502, code: 'structured_output_invalid' });
    const plain = vi.fn().mockResolvedValue('no');
    expect(await runStructured(null, plain, wire)).toBe('no');
    expect(plain).toHaveBeenCalledWith(null);
  });
});
