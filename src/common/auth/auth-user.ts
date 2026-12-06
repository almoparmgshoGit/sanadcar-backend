import type { Role } from '../../generated/prisma/client.js';

/** The authenticated caller, loaded from the database on every request (never trusted from token claims). */
export type AuthUser = {
  id: string;
  role: Role;
  sessionId: string;
};
