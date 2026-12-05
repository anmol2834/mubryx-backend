import { Injectable, OnModuleInit } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { B2bConfig } from '../b2b.config';

/** argon2 Algorithm.Argon2id */
const ARGON2ID = 2;

/**
 * Argon2id password hashing (OWASP baseline m=19 MiB, t=2, p=1; tunable via
 * env after benchmarking on the deployment host). Hashing is always done
 * OUTSIDE database transactions.
 */
@Injectable()
export class B2bPasswordService implements OnModuleInit {
  /** Verified against for unknown login IDs so timing does not reveal them. */
  private dummyHash = '';

  constructor(private readonly config: B2bConfig) {}

  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hashPassword(
      'mubryx-b2b-dummy-password-for-timing',
    );
  }

  hashPassword(password: string): Promise<string> {
    return hash(password, {
      algorithm: ARGON2ID,
      memoryCost: this.config.argon2MemoryKib,
      timeCost: this.config.argon2TimeCost,
      parallelism: 1,
    });
  }

  async verifyPassword(
    storedHash: string | null | undefined,
    password: string,
  ): Promise<boolean> {
    const target = storedHash || this.dummyHash;
    let ok = false;
    try {
      ok = await verify(target, password);
    } catch {
      ok = false;
    }
    return Boolean(storedHash) && ok;
  }

  /** Same cost as a real check, always false. */
  async verifyDummy(password: string): Promise<false> {
    try {
      await verify(this.dummyHash, password);
    } catch {
      /* ignore */
    }
    return false;
  }

  static validatePolicy(password: string): string | null {
    if (typeof password !== 'string' || password.length < 10) {
      return 'Password must be at least 10 characters.';
    }
    if (password.length > 128)
      return 'Password must be at most 128 characters.';
    return null;
  }
}
