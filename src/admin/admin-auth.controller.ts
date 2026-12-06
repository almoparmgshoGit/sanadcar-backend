import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../common/auth/decorators.js';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { clientMeta } from '../common/client-meta.js';
import { AdminAuthService } from './admin-auth.service.js';

const loginSchema = z.strictObject({
  email: z
    .string()
    .max(120)
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.email()),
  password: z.string().min(1).max(128),
  remember: z.boolean().default(false),
});

const refreshSchema = z.strictObject({ refreshToken: z.string().min(10).max(100).regex(/^rt_[\w-]+$/) });

/** Dashboard staff sign-in. These tokens only work on `/admin/*` routes. */
@AdminAccess()
@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  login(@Body({ schema: loginSchema }) dto: z.infer<typeof loginSchema>, @Req() req: Request) {
    return this.auth.login(dto.email, dto.password, dto.remember, clientMeta(req));
  }

  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  refresh(@Body({ schema: refreshSchema }) dto: z.infer<typeof refreshSchema>, @Req() req: Request) {
    return this.auth.refresh(dto.refreshToken, clientMeta(req));
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentStaff() staff: AuthStaff, @Req() req: Request) {
    await this.auth.logout(staff.id, staff.sessionId, clientMeta(req).ip);
  }

  @Get('me')
  me(@CurrentStaff() staff: AuthStaff) {
    return this.auth.me(staff.id);
  }
}
