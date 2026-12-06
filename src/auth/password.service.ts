import { Injectable, OnModuleInit } from '@nestjs/common';
import argon2 from 'argon2';

// OWASP-recommended Argon2id parameters.
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

@Injectable()
export class PasswordService implements OnModuleInit {
  /** Verified against when the user doesn't exist, so response time doesn't reveal accounts. */
  private dummyHash = '';

  async onModuleInit() {
    this.dummyHash = await argon2.hash('dummy-password-for-timing-equalisation', OPTIONS);
  }

  hash(password: string) {
    return argon2.hash(password, OPTIONS);
  }

  async verify(hash: string | null | undefined, password: string): Promise<boolean> {
    try {
      const ok = await argon2.verify(hash ?? this.dummyHash, password);
      return ok && !!hash;
    } catch {
      return false;
    }
  }
}
