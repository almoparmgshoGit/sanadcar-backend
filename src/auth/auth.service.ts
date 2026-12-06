import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { OtpService } from './otp.service.js';
import { PasswordService } from './password.service.js';
import { sha256, TokenService } from './token.service.js';
import { WhatsappOtpService, type WhatsappChallengeDto } from './whatsapp-otp.service.js';
import type {
  ChangePasswordDto,
  LoginDto,
  RegisterDto,
  ResendOtpDto,
  ResetPasswordDto,
  VerifyRegistrationDto,
  VerifyResetDto,
} from './auth.schemas.js';

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 10;

export type ClientMeta = { ip?: string; userAgent?: string };

export type TokenPair = {
  tokenType: 'Bearer';
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  /**
   * Shop-mode token, only from a password sign-in by a shop owner (business account).
   * Never returned by a refresh: a stolen refresh token cannot open shop mode.
   */
  shopToken?: string;
};

/** Employees re-enter their password at most every 12 hours to keep working in a shop. */
const EMPLOYEE_SHOP_SESSION_MS = 12 * 60 * 60 * 1000;

/** Same message for every credential failure → no account/user enumeration. */
const INVALID_CREDENTIALS = 'Invalid phone number or password';
const INVALID_CODE = 'Invalid or expired code';
const PHONE_TAKEN = 'This phone number already has an account';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly passwords: PasswordService,
    private readonly otp: OtpService,
    private readonly whatsappOtp: WhatsappOtpService,
  ) {}

  // ───────────── Registration ─────────────

  /**
   * Starts (or restarts) a registration and returns a WhatsApp challenge (reverse OTP: the user sends
   * it from this phone and gets the code back in that chat).
   * A phone number can only ever have ONE account (unique in the DB).
   * For a number that already has an account nothing is created or changed, but a code can still be
   * requested from that phone: after entering it, the phone's owner is told the number is already
   * registered. Someone who doesn't hold the phone gets exactly the same response as for a new
   * number, so the API can't be used to discover which numbers are registered (no enumeration).
   */
  async register(dto: RegisterDto): Promise<WhatsappChallengeDto> {
    await this.startRegistration(dto);
    return this.whatsappOtp.createChallenge(dto.phone, 'REGISTER');
  }

  private async startRegistration(dto: RegisterDto): Promise<void> {
    const passwordHash = await this.passwords.hash(dto.password);
    const existing = await this.prisma.user.findUnique({
      where: { phone: dto.phone },
      select: { phoneVerifiedAt: true },
    });
    if (existing?.phoneVerifiedAt) return; // its owner is told after verifying the code

    // "business" (الشركات والمؤسسات) = a shop owner → TRADER; "individual" = CUSTOMER.
    // The role comes only from this choice; ADMIN can never be self-assigned.
    const data = {
      name: dto.name,
      accountType: dto.accountType === 'business' ? ('BUSINESS' as const) : ('INDIVIDUAL' as const),
      role: dto.accountType === 'business' ? ('TRADER' as const) : ('CUSTOMER' as const),
      region: dto.region,
      governorate: dto.governorate,
      passwordHash,
    };
    if (existing) {
      // Only an unverified (pending) registration can be overwritten — enforced in the WHERE
      // clause, so a verification landing in between can't be clobbered (no TOCTOU).
      const updated = await this.prisma.user.updateMany({
        where: { phone: dto.phone, phoneVerifiedAt: null },
        data,
      });
      if (updated.count !== 1) return;
    } else {
      try {
        await this.prisma.user.create({ data: { phone: dto.phone, ...data } });
      } catch (error) {
        if (isUniqueViolation(error)) return; // concurrent registration of the same phone
        throw error;
      }
    }
  }

  async verifyRegistration(dto: VerifyRegistrationDto, meta: ClientMeta): Promise<TokenPair & { userId: string }> {
    const user = await this.prisma.user.findUnique({
      where: { phone: dto.phone },
      select: { id: true, passwordHash: true, phoneVerifiedAt: true, status: true },
    });
    // The OTP proves the caller holds this phone; only then may they learn anything about it.
    const otpOk = await this.otp.verify(dto.phone, 'REGISTER', dto.code);
    if (!user || !otpOk) {
      if (!user) await this.passwords.verify(null, dto.password); // same timing as a real check
      throw new BadRequestException(INVALID_CODE);
    }
    if (user.phoneVerifiedAt) {
      throw new ConflictException({ message: PHONE_TAKEN, code: 'PHONE_ALREADY_REGISTERED' });
    }
    // Pending registration: bind it to the password that started it (anti-hijack).
    const passwordOk = await this.passwords.verify(user.passwordHash, dto.password);
    if (user.status !== 'ACTIVE' || !passwordOk) throw new BadRequestException(INVALID_CODE);

    const activated = await this.prisma.user.updateMany({
      where: { id: user.id, phoneVerifiedAt: null },
      data: { phoneVerifiedAt: new Date() },
    });
    if (activated.count !== 1) throw new BadRequestException(INVALID_CODE);

    return { userId: user.id, ...(await this.createSession(user.id, meta, { ownerShopMode: true })) };
  }

  /**
   * A fresh WhatsApp challenge (the previous one stops working). Always answered the same way:
   * whether a code is actually sent is decided when the message arrives from the phone itself.
   */
  resendOtp(dto: ResendOtpDto): Promise<WhatsappChallengeDto> {
    return this.whatsappOtp.createChallenge(dto.phone, dto.purpose === 'register' ? 'REGISTER' : 'RESET_PASSWORD');
  }

  // ───────────── Login / sessions ─────────────

  async login(dto: LoginDto, meta: ClientMeta): Promise<TokenPair> {
    const user = await this.prisma.user.findUnique({
      where: { phone: dto.phone },
      select: { id: true, passwordHash: true, phoneVerifiedAt: true, status: true, lockedUntil: true },
    });

    // Always run Argon2 (dummy hash when the user doesn't exist) → constant-ish timing.
    const passwordOk = await this.passwords.verify(user?.passwordHash, dto.password);
    const locked = !!user?.lockedUntil && user.lockedUntil > new Date();

    if (!user || locked || !passwordOk || !user.phoneVerifiedAt || user.status !== 'ACTIVE') {
      if (user && !locked && !passwordOk) await this.recordFailedLogin(user.id);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    await this.prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
    return this.createSession(user.id, meta, { ownerShopMode: true });
  }

  /**
   * Refresh-token rotation with reuse detection:
   * every refresh token works exactly once. Presenting an already-used token (stolen/replayed,
   * or a parallel refresh race) revokes the entire session for everyone holding it.
   */
  async refresh(refreshToken: string, meta: ClientMeta): Promise<TokenPair> {
    const now = new Date();
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
      select: {
        id: true,
        usedAt: true,
        expiresAt: true,
        session: {
          select: {
            id: true,
            userId: true,
            revokedAt: true,
            expiresAt: true,
            user: { select: { status: true, phoneVerifiedAt: true } },
          },
        },
      },
    });
    if (!stored) throw new UnauthorizedException();
    const { session } = stored;

    if (stored.usedAt) {
      await this.revokeSession(session.id, 'refresh_token_reuse');
      this.logger.warn(`Refresh token reuse detected; session ${session.id} revoked`);
      throw new UnauthorizedException();
    }
    if (
      stored.expiresAt <= now ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.user.status !== 'ACTIVE' ||
      !session.user.phoneVerifiedAt
    ) {
      throw new UnauthorizedException();
    }

    const next = this.tokens.createRefreshToken();
    const rotated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.refreshToken.updateMany({
        where: { id: stored.id, usedAt: null },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return false;
      await tx.refreshToken.create({
        data: {
          sessionId: session.id,
          tokenHash: next.hash,
          expiresAt: new Date(Math.min(now.getTime() + this.tokens.refreshTtlMs, session.expiresAt.getTime())),
        },
      });
      await tx.session.update({
        where: { id: session.id },
        data: { lastUsedAt: now, ip: meta.ip, userAgent: meta.userAgent },
      });
      return true;
    });
    if (!rotated) {
      await this.revokeSession(session.id, 'refresh_token_race');
      throw new UnauthorizedException();
    }

    return {
      tokenType: 'Bearer',
      accessToken: await this.tokens.signAccessToken(session.userId, session.id),
      expiresIn: this.tokens.accessTtlSeconds,
      refreshToken: next.token,
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.revokeSession(sessionId, 'logout');
  }

  async logoutAll(userId: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'logout_all' },
    });
  }

  async listSessions(userId: string, currentSessionId: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: 'desc' },
      select: { id: true, createdAt: true, lastUsedAt: true, userAgent: true },
    });
    return sessions.map((s) => ({ ...s, current: s.id === currentSessionId }));
  }

  /** Ownership is part of the WHERE clause → a user can only revoke their own sessions (no IDOR). */
  async revokeOwnSession(userId: string, sessionId: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'revoked_by_user' },
    });
  }

  // ───────────── Passwords ─────────────

  /** Same answer for every number (no enumeration); the account is checked when the message arrives. */
  forgotPassword(phone: string): Promise<WhatsappChallengeDto> {
    return this.whatsappOtp.createChallenge(phone, 'RESET_PASSWORD');
  }

  async verifyReset(dto: VerifyResetDto): Promise<{ resetToken: string; expiresIn: number }> {
    const user = await this.prisma.user.findUnique({
      where: { phone: dto.phone },
      select: { id: true, phoneVerifiedAt: true, status: true },
    });
    const otpOk = await this.otp.verify(dto.phone, 'RESET_PASSWORD', dto.code);
    if (!otpOk || !user?.phoneVerifiedAt || user.status !== 'ACTIVE') throw new BadRequestException(INVALID_CODE);

    const { token, hash } = this.tokens.createActionToken();
    await this.prisma.$transaction([
      // Only one reset token may be outstanding.
      this.prisma.actionToken.updateMany({
        where: { userId: user.id, purpose: 'RESET_PASSWORD', usedAt: null },
        data: { usedAt: new Date() },
      }),
      this.prisma.actionToken.create({
        data: {
          userId: user.id,
          purpose: 'RESET_PASSWORD',
          tokenHash: hash,
          expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      }),
    ]);
    return { resetToken: token, expiresIn: RESET_TOKEN_TTL_MS / 1000 };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    const passwordHash = await this.passwords.hash(dto.newPassword);
    const now = new Date();
    const ok = await this.prisma.$transaction(async (tx) => {
      const token = await tx.actionToken.findUnique({
        where: { tokenHash: sha256(dto.resetToken) },
        select: { id: true, userId: true, purpose: true, usedAt: true, expiresAt: true },
      });
      if (!token || token.purpose !== 'RESET_PASSWORD' || token.usedAt || token.expiresAt <= now) return false;

      const consumed = await tx.actionToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: now } });
      if (consumed.count !== 1) return false;

      await tx.user.update({
        where: { id: token.userId },
        data: { passwordHash, passwordChangedAt: now, failedLoginCount: 0, lockedUntil: null },
      });
      // A password reset signs out every device.
      await tx.session.updateMany({
        where: { userId: token.userId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'password_reset' },
      });
      return true;
    });
    if (!ok) throw new BadRequestException('Invalid or expired reset token');
  }

  async changePassword(userId: string, currentSessionId: string, dto: ChangePasswordDto): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, phone: true },
    });
    if (!(await this.passwords.verify(user.passwordHash, dto.currentPassword))) {
      throw new BadRequestException('Current password is incorrect');
    }
    if (dto.newPassword.includes(user.phone)) throw new BadRequestException('Password must not contain the phone number');

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash: await this.passwords.hash(dto.newPassword), passwordChangedAt: now },
      }),
      // Sign out every other device.
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null, id: { not: currentSessionId } },
        data: { revokedAt: now, revokedReason: 'password_changed' },
      }),
    ]);
  }

  // ───────────── Shop mode ─────────────

  /**
   * Opens shop mode on this device after re-checking the password (step-up), and returns a shop token.
   * Owner → OWNER session for the device session's lifetime. Employee with an active job in an approved
   * shop → EMPLOYEE session for 12 hours. Anyone else → 403. Failed passwords count toward the lockout.
   */
  async openShopSession(userId: string, appSessionId: string, password: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true, lockedUntil: true } });
    const locked = !!user.lockedUntil && user.lockedUntil > new Date();
    const passwordOk = await this.passwords.verify(user.passwordHash, password);
    if (locked || !passwordOk) {
      if (!locked) await this.recordFailedLogin(userId);
      throw new BadRequestException('Password is incorrect');
    }
    await this.prisma.user.update({ where: { id: userId }, data: { failedLoginCount: 0 } });

    const appSession = await this.prisma.session.findUniqueOrThrow({ where: { id: appSessionId }, select: { expiresAt: true } });
    const role = await this.shopRole(userId);
    if (!role) throw new ForbiddenException('You are not working in a shop');
    const expiresAt =
      role.kind === 'OWNER' ? appSession.expiresAt : new Date(Math.min(appSession.expiresAt.getTime(), Date.now() + EMPLOYEE_SHOP_SESSION_MS));
    const shopToken = await this.createShopSession(userId, appSessionId, role.kind, role.memberId, expiresAt);
    return { shopToken, kind: role.kind, expiresAt };
  }

  /** Leaves shop mode on this device. */
  async closeShopSession(shopSessionId: string) {
    await this.prisma.shopSession.updateMany({ where: { id: shopSessionId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'closed' } });
  }

  /**
   * Which shop mode the account may open: its own shop (or a business account that hasn't registered
   * one yet and has no job) → OWNER; an ACTIVE job in an APPROVED shop → EMPLOYEE; otherwise none.
   */
  private async shopRole(userId: string): Promise<{ kind: 'OWNER'; memberId: null } | { kind: 'EMPLOYEE'; memberId: string } | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        shop: { select: { id: true } },
        shopMemberships: { where: { status: { in: ['ACTIVE', 'SUSPENDED'] } }, select: { id: true, status: true, shop: { select: { status: true } } } },
      },
    });
    if (!user) return null;
    if (user.shop) return { kind: 'OWNER', memberId: null };
    const job = user.shopMemberships[0];
    if (job) return job.status === 'ACTIVE' && job.shop.status === 'APPROVED' ? { kind: 'EMPLOYEE', memberId: job.id } : null;
    return user.role === 'TRADER' ? { kind: 'OWNER', memberId: null } : null;
  }

  /** One shop session per device: opening a new one closes the previous one. */
  private async createShopSession(userId: string, appSessionId: string, kind: 'OWNER' | 'EMPLOYEE', memberId: string | null, expiresAt: Date) {
    const now = new Date();
    const session = await this.prisma.$transaction(async (tx) => {
      await tx.shopSession.updateMany({ where: { appSessionId, revokedAt: null }, data: { revokedAt: now, revokedReason: 'replaced' } });
      return tx.shopSession.create({ data: { kind, userId, appSessionId, memberId, expiresAt }, select: { id: true } });
    });
    return this.tokens.signShopToken(userId, session.id, expiresAt);
  }

  // ───────────── Internals ─────────────

  private async createSession(userId: string, meta: ClientMeta, options: { ownerShopMode?: boolean } = {}): Promise<TokenPair> {
    const now = Date.now();
    const refresh = this.tokens.createRefreshToken();
    const sessionExpiresAt = new Date(now + this.tokens.refreshTtlMs);

    const session = await this.prisma.$transaction(async (tx) => {
      // Cap concurrent sessions: the oldest ones are revoked.
      const active = await tx.session.findMany({
        where: { userId, revokedAt: null, expiresAt: { gt: new Date(now) } },
        orderBy: { lastUsedAt: 'desc' },
        select: { id: true },
        skip: MAX_ACTIVE_SESSIONS - 1,
      });
      if (active.length) {
        await tx.session.updateMany({
          where: { id: { in: active.map((s) => s.id) } },
          data: { revokedAt: new Date(now), revokedReason: 'session_limit' },
        });
      }
      return tx.session.create({
        data: {
          userId,
          expiresAt: sessionExpiresAt,
          ip: meta.ip,
          userAgent: meta.userAgent,
          refreshTokens: { create: { tokenHash: refresh.hash, expiresAt: sessionExpiresAt } },
        },
        select: { id: true },
      });
    });

    // The password was just checked: an owner gets shop mode with this sign-in (employees step up later).
    const role = options.ownerShopMode ? await this.shopRole(userId) : null;
    const shopToken = role?.kind === 'OWNER' ? await this.createShopSession(userId, session.id, 'OWNER', null, sessionExpiresAt) : undefined;

    return {
      tokenType: 'Bearer',
      accessToken: await this.tokens.signAccessToken(userId, session.id),
      expiresIn: this.tokens.accessTtlSeconds,
      refreshToken: refresh.token,
      ...(shopToken ? { shopToken } : {}),
    };
  }

  private async revokeSession(sessionId: string, reason: string) {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  /** Atomic increment; locks the account for 15 minutes after 5 consecutive failures. */
  private async recordFailedLogin(userId: string) {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    if (updated.failedLoginCount >= MAX_FAILED_LOGINS) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCKOUT_MS) },
      });
    }
  }
}
