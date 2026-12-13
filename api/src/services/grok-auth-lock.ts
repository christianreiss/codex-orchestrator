import { makeAccountLock } from './provider-account-lock.js';

export const withGrokAccountLock = makeAccountLock({ engine: 'grok', label: 'Grok' });
