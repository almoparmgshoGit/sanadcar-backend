import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import type { Env } from '../config/env.js';

/**
 * Single Prisma client for the app.
 * Security rule for this codebase: only the Prisma query API and the `$queryRaw` *tagged template*
 * (which is parameterised) may be used. `$queryRawUnsafe` / `$executeRawUnsafe` are forbidden.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: ConfigService<Env, true>) {
    const adapter = new PrismaPg({
      connectionString: config.get('DATABASE_URL', { infer: true }),
      max: 10,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
      // Kills runaway queries (expensive-operation / DoS protection).
      statement_timeout: 15_000,
    });
    super({ adapter, log: ['warn', 'error'] });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
