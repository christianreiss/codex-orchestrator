import { describe, expect, it } from 'vitest';
import { createToolProtocol, parseToolTurn, toolInstructions, type GatewayTool } from '../../../../src/services/gateway-tools/protocol.js';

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
