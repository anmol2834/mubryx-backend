import { randomInt } from 'crypto';

/**
 * System-generated organization credentials.
 *
 * Login ID (also the organization's internal code, upper-cased):
 *   <prefix>-<6 random chars>, e.g. "sunr-7k3m9q" / "SUNR-7K3M9Q".
 *   prefix = first 2-4 letters of the display name ("biz" if it has fewer
 *   than 2 latin letters) so ops can recognise it; the random part comes
 *   from a CSPRNG over a 31-symbol alphabet with no look-alikes (0/o, 1/l/i),
 *   ~887M combinations per prefix, so IDs cannot be guessed or enumerated.
 *   A login ID is an identifier, not a secret: the password and the per-IP /
 *   per-login-ID throttles are what stop brute force.
 *
 * Password: 16 symbols over a 66-symbol alphabet (~96 bits of entropy) with
 *   at least one upper-case letter, lower-case letter, digit and symbol, hashed
 *   with Argon2id. Not brute-forceable online or offline.
 */
export const LOGIN_ID_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
export const LOGIN_ID_RANDOM_LENGTH = 6;
export const GENERATED_LOGIN_ID_PATTERN = /^[a-z]{2,4}-[2-9a-hjkmnp-z]{6}$/;

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '@#$%&*-+=?';
const PASSWORD_ALPHABET = UPPER + LOWER + DIGITS + SYMBOLS;
export const GENERATED_PASSWORD_LENGTH = 16;

function pick(alphabet: string): string {
  return alphabet[randomInt(0, alphabet.length)];
}

export function loginIdPrefix(displayName: string): string {
  const letters = String(displayName ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return letters.length >= 2 ? letters.slice(0, 4) : 'biz';
}

export function generateLoginId(displayName: string): string {
  let suffix = '';
  for (let i = 0; i < LOGIN_ID_RANDOM_LENGTH; i++) {
    suffix += pick(LOGIN_ID_ALPHABET);
  }
  return `${loginIdPrefix(displayName)}-${suffix}`;
}

/** Internal code shown to ops: the login ID upper-cased. */
export function internalCodeFor(loginIdNormalized: string): string {
  return loginIdNormalized.toUpperCase();
}

export function generatePassword(): string {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < GENERATED_PASSWORD_LENGTH) {
    chars.push(pick(PASSWORD_ALPHABET));
  }
  // Fisher-Yates with a CSPRNG so the guaranteed classes are not positional.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
