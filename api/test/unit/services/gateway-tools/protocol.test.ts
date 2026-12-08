import { describe, expect, it } from 'vitest';
import { correctionNote, createToolProtocol, parseToolTurn, repairJsonStrings, toolInstructions, toolQuotedTags, type GatewayTool } from '../../../../src/services/gateway-tools/protocol.js';

const tools: GatewayTool[] = [
  { name: 'terminal', schema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'integer' } } } },
  { name: 'read_file', schema: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } } } },
];

describe('gateway tool protocol: Claude native call format', () => {
  const p = createToolProtocol(tools, { mode: 'auto' }, true, 'abcd1234');

  it('reads <invoke> blocks of catalog tools as calls and types parameters by schema', () => {
    // Shape of Hermes' 13:30Z cron answer (2026-12-06).
    const out = [
      'Ich prüfe den Stand.',
      '<invoke name="read_file">\n<parameter name="path">/opt/data/state.json</parameter>\n<parameter name="limit">80</parameter>\n</invoke>',
      '',
      '<invoke name="terminal">\n<parameter name="command">echo "1"\nls -la</parameter>\n<parameter name="timeout">300</parameter>\n</invoke>',
    ].join('\n');
    expect(parseToolTurn(p, out)).toEqual({
      ok: true,
      text: 'Ich prüfe den Stand.',
      calls: [
        { name: 'read_file', input: { path: '/opt/data/state.json', limit: 80 } },
        { name: 'terminal', input: { command: 'echo "1"\nls -la', timeout: 300 } },
      ],
    });
  });

  it('drops what follows the first run of calls (made-up results) and accepts a <function_calls> wrapper', () => {
    const out = '<function_calls>\n<invoke name="terminal">\n<parameter name="command">date</parameter>\n</invoke>\n</function_calls>\n<function_results>Sun Dec 6</function_results>\nDone, it is Sunday.';
    expect(parseToolTurn(p, out)).toEqual({ ok: true, text: '', calls: [{ name: 'terminal', input: { command: 'date' } }] });
  });

  it('refuses an unknown or unclosed native call so the turn gets its corrected retry', () => {
    expect(parseToolTurn(p, '<invoke name="browser"><parameter name="url">x</parameter></invoke>')).toEqual({ ok: false, problem: '"browser" is not one of the provided tools' });
    expect(parseToolTurn(p, '<invoke name="terminal"><parameter name="command">date</parameter>')).toEqual({ ok: false, problem: 'a tool call was not closed' });
  });

  it('cuts the answer at a result the model wrote itself and keeps only the calls before it', () => {
    const out = [
      '<tool_call_abcd1234>{"name":"terminal","input":{"command":"date"}}</tool_call_abcd1234>',
      '<tool_result_abcd1234 name="terminal">Sun Dec 6</tool_result_abcd1234>',
      'It is Sunday, so I patch the state.',
      '<tool_call_abcd1234>{"name":"read_file","input":{"path":"/x"}}</tool_call_abcd1234>',
    ].join('\n');
    expect(parseToolTurn(p, out)).toEqual({ ok: true, text: '', calls: [{ name: 'terminal', input: { command: 'date' } }] });
  });

  it('asks for a retry when the answer invents a result before any call', () => {
    const out = 'Checked.\n<tool_result_abcd1234 name="terminal">ok</tool_result_abcd1234>\nAll fine.';
    const parsed = parseToolTurn(p, out);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? '' : parsed.problem).toContain('you wrote a tool result yourself');
  });

  it('prefers the protocol tag when the answer carries it', () => {
    const out = '<tool_call_abcd1234>{"name":"terminal","input":{"command":"pwd"}}</tool_call_abcd1234>';
    expect(parseToolTurn(p, out)).toEqual({ ok: true, text: '', calls: [{ name: 'terminal', input: { command: 'pwd' } }] });
  });

  it('tells the model not to use the native format', () => {
    expect(toolInstructions(p)).toContain('no <invoke>, <function_calls> or any other format');
  });
});

describe('gateway tool protocol: native call variants (Hermes 2026-12-07/08)', () => {
  const p = createToolProtocol(tools, { mode: 'auto' }, true, 'abcd1234');

  it('reads <invoke X> without name= as a call', () => {
    const out = '<invoke terminal>\n<parameter name="command">ls -la /opt/data</parameter>\n<parameter name="timeout">60</parameter>\n</invoke>';
    expect(parseToolTurn(p, out)).toEqual({ ok: true, text: '', calls: [{ name: 'terminal', input: { command: 'ls -la /opt/data', timeout: 60 } }] });
  });

  it('reads <invoke_name>X</invoke_name> closed by </invoke_name> as a call', () => {
    // Shape of the Amazon cron answer of 2026-12-07 19:00:45Z.
    const out = 'Ich schaue nach.\n<invoke_name>terminal</invoke_name>\n<parameter name="command">cd /opt/data/monitors/amazon-deliveries/ && ls -la | head</parameter>\n</invoke_name>';
    expect(parseToolTurn(p, out)).toEqual({
      ok: true,
      text: 'Ich schaue nach.',
      calls: [{ name: 'terminal', input: { command: 'cd /opt/data/monitors/amazon-deliveries/ && ls -la | head' } }],
    });
  });

  it('still refuses an unknown tool in a variant head', () => {
    expect(parseToolTurn(p, '<invoke search_files>\n<parameter name="pattern">*</parameter>\n</invoke>')).toEqual({ ok: false, problem: '"search_files" is not one of the provided tools' });
  });

  it('never hands a native call it cannot read to the client as text', () => {
    for (const out of [
      '<invoke>\n<parameter name="command">ls</parameter>\n</invoke>',
      'Moment.\n<invoke_name>\n<parameter name="command">ls</parameter>',
    ]) {
      const parsed = parseToolTurn(p, out);
      expect(parsed.ok, out).toBe(false);
      expect(parsed.ok ? '' : parsed.problem).toBe('a tool call must use exactly the tag <tool_call_abcd1234>…</tool_call_abcd1234>');
    }
  });

  it('keeps an answer that only shows markup as text', () => {
    for (const out of [
      'You can invoke the parameter list later.',
      'Set it in the config: <parameter name="browser" value="chrome"/>',
      'Hermes received raw markup like `<invoke name="terminal"><parameter name="command">ls</parameter></invoke>` in Matrix.',
      'The filter matches this:\n```\n<invoke_name>terminal</invoke_name>\n<parameter name="command">ls</parameter>\n```\nand drops it.',
    ]) {
      expect(parseToolTurn(p, out), out).toEqual({ ok: true, text: out, calls: [] });
    }
  });
});

describe('gateway tool protocol: call arguments are opaque', () => {
  const writer: GatewayTool = { name: 'write_file', schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } };
  const p = createToolProtocol([writer], { mode: 'auto' }, true, 'abcd1234');
  const call = (json: string) => `<tool_call_abcd1234>${json}</tool_call_abcd1234>`;

  it('does not cut at result or call markup inside a call (Hermes 2026-12-08: a markup filter plugin)', () => {
    const content = 'MARKERS = ("</invoke>", "<function_results>", "<tool_result_abcd1234", "</function_calls>")\n';
    const out = 'Writing it.\n' + call(JSON.stringify({ name: 'write_file', input: { path: '/opt/data/plugins/guard.py', content } }));
    expect(parseToolTurn(p, out)).toEqual({ ok: true, text: 'Writing it.', calls: [{ name: 'write_file', input: { path: '/opt/data/plugins/guard.py', content } }] });
    // A result after the call is still one the model made up.
    expect(parseToolTurn(p, out + '\n<function_results>ok</function_results>\nDone.')).toEqual({ ok: true, text: 'Writing it.', calls: [{ name: 'write_file', input: { path: '/opt/data/plugins/guard.py', content } }] });
  });

  it('names its call tag as quoted for the runner', () => {
    expect(toolQuotedTags(p)).toEqual([['<tool_call_abcd1234>', '</tool_call_abcd1234>']]);
  });

  it('accepts raw newlines and tabs inside strings as what they mean', () => {
    const raw = '{"name": "write_file", "input": {"path": "/x.py", "content": "def f():\n\treturn \\"\\\\d+\\"\n"}}';
    expect(() => JSON.parse(raw)).toThrow();
    expect(parseToolTurn(p, call(raw))).toEqual({ ok: true, text: '', calls: [{ name: 'write_file', input: { path: '/x.py', content: 'def f():\n\treturn "\\d+"\n' } }] });
  });

  it('leaves valid JSON, escapes and text outside strings unchanged', () => {
    const valid = '{\n "a": "x\\n\\"y\\" \\\\ \\u00e9 \\/",\n "b": [1, 2]\n}';
    expect(repairJsonStrings(valid)).toBe(valid);
  });

  it('does not guess a stray backslash or an unescaped quote and names the parser reason without the content', () => {
    for (const json of [
      '{"name": "write_file", "input": {"path": "/x", "content": "print("secret")"}}',
      '{"name": "write_file", "input": {"path": "/x", "content": "re.compile(\\"\\d+secret\\")"}}',
    ]) {
      const parsed = parseToolTurn(p, call(json));
      expect(parsed.ok, json).toBe(false);
      const problem = parsed.ok ? '' : parsed.problem;
      expect(problem).toMatch(/^a tool call was not valid JSON \(.+\)$/);
      expect(problem).not.toContain('secret');
    }
  });

  it('tells the corrected retry how to escape strings only for a JSON problem', () => {
    expect(correctionNote(p, 'a tool call was not valid JSON (Unexpected end of JSON input)')).toContain('inside a string write a newline as \\n');
    expect(correctionNote(p, '"x" is not one of the provided tools')).not.toContain('inside a string');
  });
});
