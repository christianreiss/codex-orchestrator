import { describe, expect, it } from 'vitest';
import { agentNameKey, namedSessionTitle } from '../../../src/services/agent-messaging/names.js';

describe('launch name policy', () => {
  it('composes names once, preserves unnamed records and shows an assigned name before a task is known', () => {
    expect(namedSessionTitle('Claudia', 'API review')).toBe('(Claudia) API review');
    expect(namedSessionTitle('Claudia', '(Claudia) API review')).toBe('(Claudia) API review');
    expect(namedSessionTitle('Claudia', null)).toBe('(Claudia)');
    expect(namedSessionTitle(null, 'API review')).toBe('API review');
  });
  it('accepts Unicode and ASCII German name spellings consistently', () => {
    expect(agentNameKey(' BÄRBEL ')).toBe('baerbel');
    expect(agentNameKey('Do\u0308rte')).toBe('doerte');
    expect(agentNameKey('Anna-Lena')).toBe('anna-lena');
  });
});
