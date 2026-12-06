import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

type Db = PrismaService | Prisma.TransactionClient;

export type AuditEntry = {
  staffId: string | null;
  action: string;
  summary: string;
  targetType?: string;
  targetId?: string;
  ip?: string;
};

/** Append-only audit trail of staff actions. Written in the same transaction as the action when possible. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  log(entry: AuditEntry, db: Db = this.prisma) {
    return db.auditLog.create({
      data: {
        staffId: entry.staffId,
        action: entry.action.slice(0, 60),
        summary: entry.summary.slice(0, 300),
        targetType: entry.targetType,
        targetId: entry.targetId,
        ip: entry.ip?.slice(0, 64),
      },
      select: { id: true },
    });
  }

  async recent(limit = 20) {
    const rows = await this.prisma.auditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 100),
      select: { id: true, action: true, summary: true, createdAt: true, staff: { select: { name: true } } },
    });
    return rows.map(({ staff, ...r }) => ({ ...r, who: staff?.name ?? 'النظام' }));
  }
}
