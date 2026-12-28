/** Content of Iris Chat at rest: JSON in a secretbox envelope. */
import type { Keyring } from '../../security/keyring.js';
import { decrypt, encrypt } from '../../security/secret-box.js';

export const seal = (value: unknown, keyring: Keyring): string => encrypt(JSON.stringify(value), keyring);
export const unseal = <T>(sealed: string, keyring: Keyring): T => JSON.parse(decrypt(sealed, keyring)) as T;
