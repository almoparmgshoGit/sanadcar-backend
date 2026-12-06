import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { createHmac, randomBytes } from 'node:crypto';
import type { OtpPurpose } from '../generated/prisma/client.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { OTP_TTL_MS, OtpService } from './otp.service.js';
import { maskNumber, WhatsappClient } from './whatsapp.client.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Time the user has to switch to WhatsApp and send the message. */
const CHALLENGE_TTL_MS = 10 * MINUTE;
const MAX_CHALLENGES_PER_HOUR = 10;
/** Above this many messages per hour a sender gets no reply at all (flooding / cost abuse). */
const MAX_INBOUND_PER_HOUR = 15;
/** Messages without a token get the "how to" reply only for the first few per hour. */
const MAX_HELP_REPLIES_PER_HOUR = 3;

const TOKEN_PREFIX = 'SANAD-';
/** 20 CSPRNG bytes → 32 base32 characters (160 bits). */
const TOKEN_RE = /SANAD-([A-Z2-7]{32})(?![A-Z2-7])/i;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SAUDI_MOBILE = /^9665\d{8}$/;

export type WhatsappChallengeDto = {
  /** The text the user sends to us unchanged (pre-filled in WhatsApp). */
  message: string;
  /** wa.me link that opens a chat with our number, message pre-filled. Null when not configured. */
  whatsappUrl: string | null;
  expiresIn: number;
  /** Development mode: the code was printed in the server console; nothing to send. */
  devMode: boolean;
};

export type InboundMessage = {
  /** Meta message id (dedupe key). */
  id: string;
  /** International format without "+", as Meta sends it. */
  sender: string;
  /** Empty for non-text messages. */
  text: string;
};

const PURPOSE_LABEL: Record<OtpPurpose, string> = {
  REGISTER: 'لإنشاء حسابك',
  RESET_PASSWORD: 'لإعادة تعيين كلمة المرور',
};

const REPLY = {
  code: (purpose: OtpPurpose, code: string) =>
    [
      `رمز التحقق ${PURPOSE_LABEL[purpose]} في سند كار:`,
      `*${code}*`,
      '',
      `صالح لمدة ${OTP_TTL_MS / MINUTE} دقائق. لا تشارك هذا الرمز مع أي شخص، فريق سند كار لن يطلبه منك أبداً.`,
    ].join('\n'),
  invalid:
    'هذه الرسالة غير صالحة أو انتهت صلاحيتها.\nاطلب رسالة جديدة من تطبيق سند كار، وأرسلها من نفس الرقم الذي أدخلته في التطبيق دون تعديل نصها.',
  wait: 'طلبت رمزاً قبل قليل. انتظر دقيقة ثم اطلب رسالة جديدة من تطبيق سند كار.',
  noAccount: 'لا يوجد حساب مفعّل بهذا الرقم في سند كار. يمكنك إنشاء حساب جديد من التطبيق.',
  help: 'أهلاً بك في سند كار.\nلاستلام رمز التحقق ابدأ من التطبيق واضغط «إرسال عبر واتساب»، ثم أرسل الرسالة كما هي دون تعديل.',
} as const;

/**
 * Reverse OTP over WhatsApp.
 *  1. The app asks for a challenge: a 160-bit CSPRNG token bound to phone + purpose, valid 10 minutes,
 *     single use, stored only as an HMAC. The same answer is given whether or not the number has an
 *     account (no enumeration); over the hourly cap a decoy token that matches nothing is returned.
 *  2. The user sends the token to our WhatsApp number. Meta tells us which number sent it, so the
 *     message proves possession of that phone: the token is accepted ONLY from the number it is bound to.
 *  3. The token is consumed atomically and an OTP is issued and sent back as a free-form reply in the
 *     same chat (customer-service window: no template needed). The user types it in the app.
 * Returning a code (instead of activating the app directly) means a victim tricked into sending an
 * attacker's token only receives the code themselves.
 */
@Injectable()
export class WhatsappOtpService {
  private readonly logger = new Logger('WhatsAppOTP');
  private readonly pepper: string;
  /** Mock providers allowed by the environment: the dashboard switch can only work where this is true. */
  readonly devModeAllowed: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly settings: SettingsService,
    private readonly whatsapp: WhatsappClient,
    config: ConfigService<Env, true>,
  ) {
    this.pepper = config.get('OTP_PEPPER', { infer: true });
    this.devModeAllowed =
      config.get('NODE_ENV', { infer: true }) !== 'production' || config.get('ALLOW_MOCK_PROVIDERS', { infer: true });
  }

  /** Dashboard switch AND environment allowance. */
  async devModeEnabled(): Promise<boolean> {
    return this.devModeAllowed && (await this.settings.get()).otpDevMode;
  }

  /**
   * Production: a WhatsApp challenge (see the class comment).
   * Development mode: no WhatsApp at all — the code is issued at once and printed in the server
   * console. The response shape is the same for every number (no enumeration) in both modes.
   */
  async createChallenge(phone: string, purpose: OtpPurpose): Promise<WhatsappChallengeDto> {
    if (await this.devModeEnabled()) {
      await this.issueToConsole(phone, purpose);
      return { message: '', whatsappUrl: null, expiresIn: OTP_TTL_MS / 1000, devMode: true };
    }

    const token = randomBase32(20);
    const stored = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wa-challenge:${phone}:${purpose}`}))`;
      const recent = await tx.whatsappChallenge.count({
        where: { phone, purpose, createdAt: { gt: new Date(Date.now() - HOUR) } },
      });
      if (recent >= MAX_CHALLENGES_PER_HOUR) return false;
      // Only the newest challenge is valid.
      await tx.whatsappChallenge.updateMany({ where: { phone, purpose, usedAt: null }, data: { usedAt: new Date() } });
      await tx.whatsappChallenge.create({
        data: { phone, purpose, tokenHash: this.hash(token), expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) },
      });
      return true;
    });
    if (!stored) this.logger.warn(`Challenge cap reached for ${maskNumber(`966${phone}`)} (decoy returned)`);

    const message = `مرحباً سند كار، أرسل لي رمز التحقق\n${TOKEN_PREFIX}${token}`;
    const number = this.whatsapp.businessNumber;
    return {
      message,
      whatsappUrl: number ? `https://wa.me/${number}?text=${encodeURIComponent(message)}` : null,
      expiresIn: CHALLENGE_TTL_MS / 1000,
      devMode: false,
    };
  }

  /** Development mode only: the OTP goes to the server console instead of WhatsApp. */
  private async issueToConsole(phone: string, purpose: OtpPurpose) {
    const masked = `${phone.slice(0, 2)}*****${phone.slice(-2)}`;
    if (!(await this.isEligible(phone, purpose))) {
      this.logger.warn(`[DEV] ${masked}: no code (${purpose === 'REGISTER' ? 'no pending registration' : 'no verified account'})`);
      return;
    }
    const code = await this.otp.issue(phone, purpose);
    if (!code) {
      this.logger.warn(`[DEV] ${masked}: no code — wait 60 s between codes (max 5 per hour)`);
      return;
    }
    console.log(
      [
        '',
        '==================================================',
        '  SANAD CAR  |  OTP (development mode)',
        `  Phone   : +966 ${phone}`,
        `  Purpose : ${purpose === 'REGISTER' ? 'registration' : 'password reset'}`,
        `  Code    : ${code}`,
        `  Valid for ${OTP_TTL_MS / MINUTE} minutes`,
        '==================================================',
        '',
      ].join('\n'),
    );
    this.logger.log(`[DEV] OTP for ${masked}: ${code}`);
  }

  /**
   * Same rules as before WhatsApp: a registration code for any existing (pending or registered)
   * account — its owner is told after verifying — and a reset code only for a verified account.
   */
  private async isEligible(phone: string, purpose: OtpPurpose) {
    const user = await this.prisma.user.findUnique({ where: { phone }, select: { phoneVerifiedAt: true, status: true } });
    return user?.status === 'ACTIVE' && (purpose === 'REGISTER' || !!user.phoneVerifiedAt);
  }

  /**
   * Handles one inbound message and returns the reply text to send, or null for no reply.
   * Safe to call twice with the same message (Meta retries): the message id is recorded first.
   */
  async handleInbound(msg: InboundMessage): Promise<string | null> {
    try {
      await this.prisma.whatsappInbound.create({ data: { id: msg.id.slice(0, 160), sender: msg.sender.slice(0, 20) } });
    } catch (error) {
      if (isUniqueViolation(error)) return null; // already handled
      throw error;
    }

    const lastHour = await this.prisma.whatsappInbound.count({
      where: { sender: msg.sender, createdAt: { gt: new Date(Date.now() - HOUR) } },
    });
    if (lastHour > MAX_INBOUND_PER_HOUR) return null;

    const match = TOKEN_RE.exec(msg.text);
    if (!match) return lastHour <= MAX_HELP_REPLIES_PER_HOUR ? REPLY.help : null;
    if (!SAUDI_MOBILE.test(msg.sender)) return REPLY.invalid;
    const phone = msg.sender.slice(3);

    // Bound to this sender, unused, unexpired — checked and consumed in one conditional UPDATE.
    const now = new Date();
    const challenge = await this.prisma.whatsappChallenge.findUnique({
      where: { tokenHash: this.hash(match[1].toUpperCase()) },
      select: { id: true, phone: true, purpose: true },
    });
    if (!challenge || challenge.phone !== phone) return REPLY.invalid;
    const consumed = await this.prisma.whatsappChallenge.updateMany({
      where: { id: challenge.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (consumed.count !== 1) return REPLY.invalid;

    if (!(await this.isEligible(phone, challenge.purpose))) {
      return challenge.purpose === 'RESET_PASSWORD' ? REPLY.noAccount : REPLY.invalid;
    }

    const code = await this.otp.issue(phone, challenge.purpose);
    return code ? REPLY.code(challenge.purpose, code) : REPLY.wait;
  }

  /** Real message from the webhook: handled, then answered through the Cloud API. */
  async handleAndReply(msg: InboundMessage): Promise<void> {
    const reply = await this.handleInbound(msg);
    if (reply) await this.whatsapp.sendText(msg.sender, reply);
  }

  /** Housekeeping, nightly: old challenges and the inbound-message log. */
  @Cron('0 30 3 * * *', { name: 'whatsapp-otp-cleanup', timeZone: 'Asia/Riyadh' })
  async cleanup() {
    const dayAgo = new Date(Date.now() - 24 * HOUR);
    const weekAgo = new Date(Date.now() - 7 * 24 * HOUR);
    try {
      await this.prisma.whatsappChallenge.deleteMany({ where: { expiresAt: { lt: dayAgo } } });
      await this.prisma.whatsappInbound.deleteMany({ where: { createdAt: { lt: weekAgo } } });
    } catch (error) {
      this.logger.error(`Cleanup failed: ${error instanceof Error ? error.message : 'error'}`);
    }
  }

  private hash(token: string) {
    return createHmac('sha256', this.pepper).update(`wa-challenge|${token}`).digest('hex');
  }
}

/** RFC 4648 base32 (no padding) of `bytes` CSPRNG bytes; bytes must be a multiple of 5. */
function randomBase32(bytes: number) {
  const buf = randomBytes(bytes);
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}
