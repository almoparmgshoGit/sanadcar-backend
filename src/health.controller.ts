import { Controller, Get } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from './common/auth/decorators.js';

/** Liveness probe. Deliberately reveals nothing (no versions, no dependencies). */
@Controller('health')
export class HealthController {
  @Public()
  @SkipThrottle()
  @Get()
  health() {
    return { status: 'ok' };
  }
}
