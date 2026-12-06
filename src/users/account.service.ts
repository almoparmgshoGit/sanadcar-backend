import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from '../auth/password.service.js';
import { FileStorageService } from '../files/file-storage.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { withUniqueRetry } from '../common/random-codes.js';

/** Never a valid Saudi mobile (starts with "x"), so it can't log in or collide with a real number. */
const tombstonePhone = () => `x${randomBytes(4).toString('hex')}`;

@Injectable()
export class AccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly files: FileStorageService,
  ) {}

  // ───────────── Favorites ─────────────

  /** Only approved (public) shops can be favorited; anything else is a 404 (no existence oracle). */
  async addFavorite(userId: string, shopId: string) {
    const shop = await this.prisma.shop.count({ where: { id: shopId, status: 'APPROVED' } });
    if (!shop) throw new NotFoundException('Shop not found');
    const count = await this.prisma.favorite.count({ where: { userId } });
    if (count >= 200) throw new BadRequestException('Too many favorites');
    await this.prisma.favorite.upsert({
      where: { userId_shopId: { userId, shopId } },
      create: { userId, shopId },
      update: {},
    });
  }

  async removeFavorite(userId: string, shopId: string) {
    await this.prisma.favorite.deleteMany({ where: { userId, shopId } });
  }

  async favoriteIds(userId: string) {
    const rows = await this.prisma.favorite.findMany({ where: { userId }, select: { shopId: true } });
    return rows.map((r) => r.shopId);
  }

  // ───────────── Account deletion ─────────────

  /**
   * Deletes the account (re-authenticated with the password).
   *  - Blocked while money is open: the user's unpaid/processing invoices, or for a trader, the shop's
   *    unpaid invoices or paid invoices not yet settled (the shop must be paid out first).
   *  - Personal data is erased (name, phone, email, photo, cars, region, password, sessions, notifications, favorites,
   *    the shop's bank account). Invoices, payments and payouts are kept (legal/financial records),
   *    now attached to an anonymous tombstone account. A trader's shop is hidden (suspended).
   */
  async deleteAccount(userId: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true, phone: true, avatarFile: true, shop: { select: { id: true } } },
    });
    if (!user) throw new NotFoundException();
    if (!(await this.passwords.verify(user.passwordHash, password))) throw new BadRequestException('Password is incorrect');

    const [openInvoices, shopOpen] = await Promise.all([
      this.prisma.invoice.count({ where: { customerId: userId, status: { in: ['UNPAID', 'PROCESSING'] } } }),
      user.shop
        ? this.prisma.invoice.count({
            where: {
              shopId: user.shop.id,
              OR: [{ status: { in: ['UNPAID', 'PROCESSING'] } }, { status: 'PAID', payoutId: null }],
            },
          })
        : Promise.resolve(0),
    ]);
    if (openInvoices > 0) throw new ConflictException('You have unpaid invoices');
    if (shopOpen > 0) throw new ConflictException('Your shop has open invoices or unsettled payouts');

    const now = new Date();
    const unusable = await this.passwords.hash(randomBytes(32).toString('base64url'));
    await withUniqueRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokedReason: 'account_deleted' } });
          await tx.actionToken.deleteMany({ where: { userId } });
          await tx.otpCode.deleteMany({ where: { phone: user.phone } });
          await tx.notification.deleteMany({ where: { userId } });
          await tx.favorite.deleteMany({ where: { userId } });
          await tx.vehicle.deleteMany({ where: { userId } });
          await tx.reviewReport.deleteMany({ where: { reporterId: userId, status: 'OPEN' } });
          // Leaves any shop they work in (the owner keeps the employee's history).
          await tx.shopMember.updateMany({
            where: { userId, status: { in: ['ACTIVE', 'SUSPENDED'] } },
            data: { status: 'REMOVED', endedAt: now },
          });
          await tx.shopMember.updateMany({ where: { phone: user.phone, status: 'INVITED' }, data: { status: 'REMOVED', endedAt: now } });
          if (user.shop) {
            await tx.shopMember.updateMany({
              where: { shopId: user.shop.id, status: { in: ['INVITED', 'ACTIVE', 'SUSPENDED'] } },
              data: { status: 'REMOVED', endedAt: now },
            });
            await tx.shopBankAccount.deleteMany({ where: { shopId: user.shop.id } });
            await tx.shop.update({
              where: { id: user.shop.id },
              data: { status: 'SUSPENDED', reviewNote: 'حُذف حساب المالك', verified: false },
            });
          }
          await tx.user.update({
            where: { id: userId },
            data: {
              name: 'حساب محذوف',
              phone: tombstonePhone(),
              email: null,
              avatarFile: null,
              region: '',
              governorate: '',
              passwordHash: unusable,
              status: 'SUSPENDED',
              notificationsEnabled: false,
              deletedAt: now,
            },
          });
        }),
      isUniqueViolation,
    );
    if (user.avatarFile) await this.files.delete(user.avatarFile);
  }
}
