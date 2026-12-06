import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { OtpPurpose } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Env } from '../config/env.js';

export const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_SENDS_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;

/**
 * One-time codes, delivered by the caller (WhatsApp reply — see WhatsappOtpService).
 *  - Codes come from a CSPRNG and are stored only as HMAC(pepper) hashes.
 *  - Per phone+purpose: 60 s cooldown and max 5 codes/hour (flooding / brute force across codes).
 *  - Max 5 guesses per code, 5-minute expiry, single use, purpose-bound (OTP brute force / reuse).
 *  - Issuing is serialised per phone with an advisory lock, and verification consumes atomically
 *    (no race conditions / TOCTOU between check and use).
 */
@Injectable()
export class OtpService {
  private readonly pepper: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.pepper = config.get('OTP_PEPPER', { infer: true });
  }

  /** Creates a new code, or returns null when the rate limits apply. The caller delivers it. */
  async issue(phone: string, purpose: OtpPurpose): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const lockKey = `otp:${phone}:${purpose}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      const now = Date.now();
      const recent = await tx.otpCode.findMany({
        where: { phone, purpose, createdAt: { gt: new Date(now - 60 * 60 * 1000) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (recent.length >= MAX_SENDS_PER_HOUR) return null;
      if (recent[0] && now - recent[0].createdAt.getTime() < RESEND_COOLDOWN_MS) return null;

      // Only the newest code is ever valid.
      await tx.otpCode.updateMany({ where: { phone, purpose, consumedAt: null }, data: { consumedAt: new Date() } });

      const newCode = randomInt(0, 1_000_000).toString().padStart(6, '0');
      await tx.otpCode.create({
        data: { phone, purpose, codeHash: this.hash(phone, purpose, newCode), expiresAt: new Date(now + OTP_TTL_MS) },
      });
      return newCode;
    });
  }

  /** True only once, for the latest unexpired code. Wrong guesses are counted. */
  async verify(phone: string, purpose: OtpPurpose, code: string): Promise<boolean> {
    const otp = await this.prisma.otpCode.findFirst({
      where: { phone, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, codeHash: true, attempts: true },
    });
    if (!otp || otp.attempts >= MAX_ATTEMPTS) return false;

    // Count the attempt first (atomically), so parallel guesses can't exceed the limit.
    const counted = await this.prisma.otpCode.updateMany({
      where: { id: otp.id, attempts: { lt: MAX_ATTEMPTS }, consumedAt: null },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count !== 1) return false;

    const expected = Buffer.from(otp.codeHash, 'hex');
    const actual = Buffer.from(this.hash(phone, purpose, code), 'hex');
    if (!timingSafeEqual(expected, actual)) return false;

    const consumed = await this.prisma.otpCode.updateMany({
      where: { id: otp.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return consumed.count === 1;
  }

  private hash(phone: string, purpose: OtpPurpose, code: string) {
    return createHmac('sha256', this.pepper).update(`${phone}|${purpose}|${code}`).digest('hex');
  }
}
