import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    // Migrations must use Neon's direct (non-pooled) connection.
    url: process.env.DIRECT_DATABASE_URL ? env('DIRECT_DATABASE_URL') : env('DATABASE_URL'),
  },
});
