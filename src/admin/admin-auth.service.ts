import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from '../auth/password.service.js';
import { sha256, TokenService } from '../auth/token.service.js';
import type { ClientMeta } from '../auth/auth.service.js';
import { ADMIN_PERMISSIONS } from '../common/auth/admin.js';
import { AuditService } from './audit.service.js';

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
/** Absolute staff session lifetime: a work day, or a week with "remember me". */
const SESSION_MS = 12 * 60 * 60 * 1000;
const REMEMBER_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export type StaffTokens = {
  tokenType: 'Bearer';
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  /** Absolute end of the session (for the dashboard's cookie lifetime). */
  sessionExpiresAt: string;
};

const INVALID = 'Invalid email or password';

/**
 * Dashboard staff authentication. Same protections as the app (Argon2id, lockout, generic errors,
 * dummy-hash timing, rotating refresh tokens with reuse detection) but separate tables and a
 * separate JWT audience. Every login attempt is written to the audit log.
 */
@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string, remember: boolean, meta: ClientMeta): Promise<StaffTokens> {
    const staff = await this.prisma.staff.findUnique({
      where: { email },
      select: { id: true, name: true, passwordHash: true, status: true, lockedUntil: true },
    });
    const passwordOk = await this.passwords.verify(staff?.passwordHash, password);
    const locked = !!staff?.lockedUntil && staff.lockedUntil > new Date();

    if (!staff || locked || !passwordOk || staff.status !== 'ACTIVE') {
      if (staff && !locked && !passwordOk) await this.recordFailure(staff.id);
      await this.audit.log({
        staffId: staff?.id ?? null,
        action: 'auth.login_failed',
        summary: staff ? `محاولة دخول فاشلة لحساب «${staff.name}»` : 'محاولة دخول فاشلة ببريد غير مسجل',
        ip: meta.ip,
      });
      throw new UnauthorizedException(INVALID);
    }

    await this.prisma.staff.update({ where: { id: staff.id }, data: { failedLoginCount: 0, lockedUntil: null, lastActiveAt: new Date() } });
    await this.audit.log({ staffId: staff.id, action: 'auth.login', summary: 'سجّل الدخول إلى لوحة التحكم', ip: meta.ip });
    return this.createSession(staff.id, remember ? REMEMBER_SESSION_MS : SESSION_MS, meta);
  }

  async refresh(refreshToken: string, meta: ClientMeta): Promise<StaffTokens> {
    const now = new Date();
    const stored = await this.prisma.staffRefreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
      select: {
        id: true,
        usedAt: true,
        expiresAt: true,
        session: { select: { id: true, staffId: true, revokedAt: true, expiresAt: true, staff: { select: { status: true } } } },
      },
    });
    if (!stored) throw new UnauthorizedException();
    const { session } = stored;

    if (stored.usedAt) {
      await this.revoke(session.id, 'refresh_token_reuse');
      this.logger.warn(`Staff refresh token reuse; session ${session.id} revoked`);
      await this.audit.log({ staffId: session.staffId, action: 'auth.token_reuse', summary: 'تم إنهاء جلسة بسبب إعادة استخدام رمز تجديد', ip: meta.ip });
      throw new UnauthorizedException();
    }
    if (stored.expiresAt <= now || session.revokedAt || session.expiresAt <= now || session.staff.status !== 'ACTIVE') {
      throw new UnauthorizedException();
    }

    const next = this.tokens.createRefreshToken();
    const rotated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.staffRefreshToken.updateMany({ where: { id: stored.id, usedAt: null }, data: { usedAt: now } });
      if (claimed.count !== 1) return false;
      await tx.staffRefreshToken.create({ data: { sessionId: session.id, tokenHash: next.hash, expiresAt: session.expiresAt } });
      await tx.staffSession.update({ where: { id: session.id }, data: { lastUsedAt: now, ip: meta.ip, userAgent: meta.userAgent } });
      return true;
    });
    if (!rotated) {
      await this.revoke(session.id, 'refresh_token_race');
      throw new UnauthorizedException();
    }

    return {
      tokenType: 'Bearer',
      accessToken: await this.tokens.signAccessToken(session.staffId, session.id, 'admin'),
      expiresIn: this.tokens.accessTtlSeconds,
      refreshToken: next.token,
      sessionExpiresAt: session.expiresAt.toISOString(),
    };
  }

  async logout(staffId: string, sessionId: string, ip?: string) {
    await this.revoke(sessionId, 'logout');
    await this.audit.log({ staffId, action: 'auth.logout', summary: 'سجّل الخروج من لوحة التحكم', ip });
  }

  async me(staffId: string) {
    const staff = await this.prisma.staff.findUniqueOrThrow({
      where: { id: staffId },
      select: { id: true, name: true, email: true, role: { select: { id: true, name: true, permissions: true, locked: true } } },
    });
    const permissions = staff.role.locked ? [...ADMIN_PERMISSIONS] : staff.role.permissions;
    return { id: staff.id, name: staff.name, email: staff.email, role: { id: staff.role.id, name: staff.role.name }, permissions };
  }

  private async createSession(staffId: string, lifetimeMs: number, meta: ClientMeta): Promise<StaffTokens> {
    const refresh = this.tokens.createRefreshToken();
    const expiresAt = new Date(Date.now() + lifetimeMs);
    const session = await this.prisma.staffSession.create({
      data: {
        staffId,
        expiresAt,
        ip: meta.ip,
        userAgent: meta.userAgent,
        refreshTokens: { create: { tokenHash: refresh.hash, expiresAt } },
      },
      select: { id: true },
    });
    return {
      tokenType: 'Bearer',
      accessToken: await this.tokens.signAccessToken(staffId, session.id, 'admin'),
      expiresIn: this.tokens.accessTtlSeconds,
      refreshToken: refresh.token,
      sessionExpiresAt: expiresAt.toISOString(),
    };
  }

  private revoke(sessionId: string, reason: string) {
    return this.prisma.staffSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  private async recordFailure(staffId: string) {
    const updated = await this.prisma.staff.update({
      where: { id: staffId },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    if (updated.failedLoginCount >= MAX_FAILED_LOGINS) {
      await this.prisma.staff.update({
        where: { id: staffId },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCKOUT_MS) },
      });
    }
  }
}
