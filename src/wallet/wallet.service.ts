import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, WalletTxType } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { paginate } from '../common/validation.js';

type Tx = Prisma.TransactionClient;

/**
 * Customer wallet. Money rules:
 *  - The balance lives on the user row and only changes through `apply`, inside the caller's transaction,
 *    with the user row locked (SELECT … FOR UPDATE) → concurrent refunds/payments serialise, no lost updates.
 *  - Every change writes an append-only ledger row with the resulting balance (auditable, reconcilable).
 *  - A debit that would go below zero is refused (and the DB CHECK refuses it too).
 */
@Injectable()
export class WalletService {
  constructor(private readonly prisma: PrismaService) {}

  async apply(
    tx: Tx,
    userId: string,
    amount: number,
    link: { type: WalletTxType; invoiceId?: string; paymentId?: string; refundId?: string },
  ): Promise<number> {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new BadRequestException('Invalid wallet amount');
    const rows = await tx.$queryRaw<{ walletBalance: number }[]>`
      SELECT "walletBalance" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException('User not found');
    const balanceAfter = Number(rows[0].walletBalance) + amount;
    if (balanceAfter < 0) throw new BadRequestException('Insufficient wallet balance');
    await tx.user.update({ where: { id: userId }, data: { walletBalance: balanceAfter } });
    await tx.walletTransaction.create({ data: { userId, amount, balanceAfter, ...link } });
    return balanceAfter;
  }

  /** The caller's own wallet (no user id input → no IDOR). Amounts in halalas. */
  async forUser(userId: string, page = 1, limit = 30) {
    const [user, items, total] = await this.prisma.$transaction([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
      this.prisma.walletTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        ...paginate(page, limit),
        select: {
          id: true,
          type: true,
          amount: true,
          balanceAfter: true,
          createdAt: true,
          invoice: { select: { id: true, number: true, shop: { select: { name: true } } } },
          refund: { select: { reference: true, reason: true } },
        },
      }),
      this.prisma.walletTransaction.count({ where: { userId } }),
    ]);
    return {
      balance: user.walletBalance,
      items: items.map((t) => ({
        id: t.id,
        type: t.type.toLowerCase(),
        amount: t.amount,
        balanceAfter: t.balanceAfter,
        createdAt: t.createdAt,
        invoice: t.invoice ? { id: t.invoice.id, number: t.invoice.number, shop: t.invoice.shop.name } : null,
        refund: t.refund ? { reference: t.refund.reference, reason: t.refund.reason } : null,
      })),
      page,
      limit,
      total,
    };
  }
}
