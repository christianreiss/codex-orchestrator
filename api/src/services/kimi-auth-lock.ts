import { makeAccountLock } from './provider-account-lock.js';

export const withKimiAccountLock = makeAccountLock({ engine: 'kimi', label: 'Kimi' });
