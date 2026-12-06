import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, Public } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import { clientMeta } from '../common/client-meta.js';
import { CurrentShop, ShopAccess, type ShopActor } from '../common/auth/shop.js';
import { uuidSchema } from '../common/validation.js';
import { AuthService } from './auth.service.js';
import type { WhatsappChallengeDto } from './whatsapp-otp.service.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  openShopSessionSchema,
  refreshSchema,
  registerSchema,
  resendOtpSchema,
  resetPasswordSchema,
  verifyRegistrationSchema,
  verifyResetSchema,
  type ChangePasswordDto,
  type ForgotPasswordDto,
  type LoginDto,
  type OpenShopSessionDto,
  type RefreshDto,
  type RegisterDto,
  type ResendOtpDto,
  type ResetPasswordDto,
  type VerifyRegistrationDto,
  type VerifyResetDto,
} from './auth.schemas.js';

const MINUTE = 60_000;
/** Reverse OTP: the app shows this challenge and the user sends it to us on WhatsApp. */
const challenge = (dto: WhatsappChallengeDto) => ({ status: 'whatsapp_challenge' as const, ...dto });

/**
 * Per-IP rate limits here are a first layer; per-account limits (lockout, OTP quotas)
 * live in the database so they hold across IPs and server instances.
 */
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('register')
  @HttpCode(202)
  async register(@Body({ schema: registerSchema }) dto: RegisterDto) {
    return challenge(await this.auth.register(dto));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Post('register/verify')
  @HttpCode(200)
  verifyRegistration(@Body({ schema: verifyRegistrationSchema }) dto: VerifyRegistrationDto, @Req() req: Request) {
    return this.auth.verifyRegistration(dto, clientMeta(req));
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: MINUTE } })
  @Post('otp/resend')
  @HttpCode(202)
  async resendOtp(@Body({ schema: resendOtpSchema }) dto: ResendOtpDto) {
    return challenge(await this.auth.resendOtp(dto));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Post('login')
  @HttpCode(200)
  login(@Body({ schema: loginSchema }) dto: LoginDto, @Req() req: Request) {
    return this.auth.login(dto, clientMeta(req));
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: MINUTE } })
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body({ schema: refreshSchema }) dto: RefreshDto, @Req() req: Request) {
    return this.auth.refresh(dto.refreshToken, clientMeta(req));
  }

  /**
   * Shop mode on this device (step-up with the password). Called with the device (app) token;
   * returns a separate shop token. Strict limit: it checks the password.
   */
  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('shop-session')
  @HttpCode(200)
  openShopSession(@CurrentUser() user: AuthUser, @Body({ schema: openShopSessionSchema }) dto: OpenShopSessionDto) {
    return this.auth.openShopSession(user.id, user.sessionId, dto.password);
  }

  /** Leaves shop mode (called with the shop token). */
  @ShopAccess('member')
  @Delete('shop-session')
  @HttpCode(204)
  async closeShopSession(@CurrentShop() shop: ShopActor) {
    await this.auth.closeShopSession(shop.shopSessionId);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() user: AuthUser) {
    await this.auth.logout(user.sessionId);
  }

  @Post('logout-all')
  @HttpCode(204)
  async logoutAll(@CurrentUser() user: AuthUser) {
    await this.auth.logoutAll(user.id);
  }

  @Get('sessions')
  sessions(@CurrentUser() user: AuthUser) {
    return this.auth.listSessions(user.id, user.sessionId);
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  async revokeSession(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    await this.auth.revokeOwnSession(user.id, id);
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: MINUTE } })
  @Post('password/forgot')
  @HttpCode(202)
  async forgotPassword(@Body({ schema: forgotPasswordSchema }) dto: ForgotPasswordDto) {
    return challenge(await this.auth.forgotPassword(dto.phone));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Post('password/verify')
  @HttpCode(200)
  verifyReset(@Body({ schema: verifyResetSchema }) dto: VerifyResetDto) {
    return this.auth.verifyReset(dto);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('password/reset')
  @HttpCode(204)
  async resetPassword(@Body({ schema: resetPasswordSchema }) dto: ResetPasswordDto) {
    await this.auth.resetPassword(dto);
  }

  @Throttle({ default: { limit: 5, ttl: MINUTE } })
  @Post('password/change')
  @HttpCode(204)
  async changePassword(@CurrentUser() user: AuthUser, @Body({ schema: changePasswordSchema }) dto: ChangePasswordDto) {
    await this.auth.changePassword(user.id, user.sessionId, dto);
  }
}
