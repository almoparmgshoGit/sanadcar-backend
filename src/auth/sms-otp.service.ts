import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import type { OtpPurpose } from '../generated/prisma/client.js';
import type { Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { AuthenticaClient, AuthenticaError, toE164 } from './authentica.client.js';
import { OTP_TTL_MS, OtpService, RESEND_COOLDOWN_MS } from './otp.service.js';

/** Code length used in development mode when no provider is configured yet. */
const DEFAULT_CODE_LENGTH = 4;

export const OTP_UNAVAILABLE = 'خدمة التحقق غير متاحة حالياً، حاول بعد قليل';

export type OtpSentDto = {
  expiresIn: number;
  /** Seconds before another code can be requested. */
  resendIn: number;
  /** Digits in the code: the app shows this many boxes. */
  codeLength: number;
  /** Development mode (dashboard switch): no SMS, the code is printed in the server console. */
  devMode: boolean;
};

const mask = (phone: string) => `${phone.slice(0, 2)}*****${phone.slice(-2)}`;

/**
 * OTP by SMS through Authentica, or the server console in development mode.
 * The answer is the same for every number, registered or not, and is returned before the SMS
 * goes out, so neither its content nor its timing tells whether a number has an account
 * (no enumeration). Whether a code is actually sent is decided here:
 *  - registration: any existing account (its owner is told after verifying);
 *  - password reset: only a verified, active account.
 */
@Injectable()
export class SmsOtpService {
  private readonly logger = new Logger('SmsOTP');
  /** Mock providers allowed by the environment: the dashboard switch can only work where this is true. */
  readonly devModeAllowed: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly settings: SettingsService,
    private readonly authentica: AuthenticaClient,
    config: ConfigService<Env, true>,
  ) {
    this.devModeAllowed =
      config.get('NODE_ENV', { infer: true }) !== 'production' || config.get('ALLOW_MOCK_PROVIDERS', { infer: true });
  }

  /** Dashboard switch AND environment allowance. */
  async devModeEnabled(): Promise<boolean> {
    return this.devModeAllowed && (await this.settings.get()).otpDevMode;
  }

  async send(phone: string, purpose: OtpPurpose): Promise<OtpSentDto> {
    const devMode = await this.devModeEnabled();
    const provider = await this.settings.smsProvider();
    if (!devMode && !provider) {
      this.logger.error('OTP requested but no SMS provider key is set (dashboard → Settings → SMS verification)');
      throw new ServiceUnavailableException(OTP_UNAVAILABLE);
    }
    const codeLength = provider?.codeLength ?? (await this.settings.get()).smsCodeLength ?? DEFAULT_CODE_LENGTH;

    // Not awaited: the response must not depend on whether a code is sent.
    void this.deliver(phone, purpose, devMode, codeLength).catch((error: unknown) =>
      this.logger.error(`OTP for ${mask(phone)} not sent: ${error instanceof Error ? error.message : 'error'}`),
    );
    return { expiresIn: OTP_TTL_MS / 1000, resendIn: RESEND_COOLDOWN_MS / 1000, codeLength, devMode };
  }

  /**
   * Checks a code. Provider codes are checked by Authentica; when it can't answer, the attempt
   * stays counted and the caller gets 503 (not "wrong code").
   */
  verify(phone: string, purpose: OtpPurpose, code: string): Promise<boolean> {
    return this.otp.verify(phone, purpose, code, async (candidate) => {
      const provider = await this.settings.smsProvider();
      if (!provider) throw new ServiceUnavailableException(OTP_UNAVAILABLE);
      try {
        return await this.authentica.verify(provider.apiKey, toE164(phone), candidate);
      } catch (error) {
        this.logger.error(`OTP check for ${mask(phone)} failed: ${error instanceof Error ? error.message : 'error'}`);
        throw new ServiceUnavailableException(OTP_UNAVAILABLE);
      }
    });
  }

  /** Dashboard "test connection": the key works and how many credits remain. Nothing is sent. */
  async testConnection(): Promise<{ ok: true; balance: number } | { ok: false; reason: 'no_key' | 'invalid_key' | 'unreachable' }> {
    const provider = await this.settings.smsProvider();
    if (!provider) return { ok: false, reason: 'no_key' };
    try {
      return { ok: true, balance: await this.authentica.balance(provider.apiKey) };
    } catch (error) {
      const status = error instanceof AuthenticaError ? error.status : 0;
      this.logger.warn(`Authentica connection test failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, reason: status === 401 || status === 403 ? 'invalid_key' : 'unreachable' };
    }
  }

  private async deliver(phone: string, purpose: OtpPurpose, devMode: boolean, codeLength: number) {
    if (!(await this.isEligible(phone, purpose))) {
      if (devMode) this.logger.warn(`[DEV] ${mask(phone)}: no code (${purpose === 'REGISTER' ? 'no pending registration' : 'no verified account'})`);
      return;
    }

    if (devMode) {
      const code = await this.otp.issue(phone, purpose, { kind: 'local', length: codeLength });
      if (code === null) {
        this.logger.warn(`[DEV] ${mask(phone)}: no code — wait 60 s between codes (max 5 per hour)`);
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
          `  Valid for ${OTP_TTL_MS / 60_000} minutes`,
          '==================================================',
          '',
        ].join('\n'),
      );
      // Same line as before (development only): test/security-smoke.mjs reads codes from it.
      this.logger.log(`[DEV] OTP for ${mask(phone)}: ${code}`);
      return;
    }

    const provider = await this.settings.smsProvider();
    if (!provider) return;
    if ((await this.otp.issue(phone, purpose, { kind: 'provider' })) === null) return; // rate limited
    await this.authentica.send(provider, toE164(phone));
  }

  /** A registration code for any existing (pending or registered) account; a reset code only for a verified one. */
  private async isEligible(phone: string, purpose: OtpPurpose) {
    const user = await this.prisma.user.findUnique({ where: { phone }, select: { phoneVerifiedAt: true, status: true } });
    return user?.status === 'ACTIVE' && (purpose === 'REGISTER' || !!user.phoneVerifiedAt);
  }

  /** Housekeeping, nightly. */
  @Cron('0 30 3 * * *', { name: 'otp-cleanup', timeZone: 'Asia/Riyadh' })
  async cleanup() {
    try {
      await this.otp.purgeExpired();
    } catch (error) {
      this.logger.error(`Cleanup failed: ${error instanceof Error ? error.message : 'error'}`);
    }
  }
}
