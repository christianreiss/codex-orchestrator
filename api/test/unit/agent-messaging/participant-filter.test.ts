import { describe, expect, it } from 'vitest';

import { addressMatchesParticipant } from '../../../src/services/agent-messaging/participant-filter.js';

const SERVER = '00000000-0000-4000-8000-000000000001';
const alissa = { id: '66666666-6666-4666-8666-666666666666', address: 'agent:66666666-6666-4666-8666-666666666666', launchName: 'Alissa', displayAlias: 'release-bot' };

describe('addressMatchesParticipant', () => {
  it('matches launch name, alias, address and id case-insensitively', () => {
    expect(addressMatchesParticipant(alissa, 'aliss')).toBe(true);
    expect(addressMatchesParticipant(alissa, ' RELEASE ')).toBe(true);
    expect(addressMatchesParticipant(alissa, 'agent:6666')).toBe(true);
    expect(addressMatchesParticipant(alissa, 'marietta')).toBe(false);
  });

  it('matches everything for an empty term and names the reserved address Server', () => {
    expect(addressMatchesParticipant(alissa, '  ')).toBe(true);
    expect(addressMatchesParticipant({ id: SERVER, address: `agent:${SERVER}`, launchName: null, displayAlias: null }, 'server')).toBe(true);
  });
});
