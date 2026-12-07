import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { tap } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service.js';
import { SHOP_ACTIVITY_KEY, type ShopRequest } from '../auth/shop.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Records successful shop writes marked with @ShopActivity() — by the owner or an employee —
 * so the owner can see who issued, cancelled or confirmed what. Failed requests are not logged.
 * A logging failure never fails the user's request.
 */
@Injectable()
export class ShopActivityInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ShopActivityInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const action = this.reflector.getAllAndOverride<string | undefined>(
      SHOP_ACTIVITY_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!action || context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<ShopRequest>();

    return next.handle().pipe(
      tap((result: unknown) => {
        const actor = request.shopActor;
        if (!actor?.shopId || request.skipShopActivity) return;
        const fromBody =
          result && typeof result === 'object' && 'id' in result
            ? (result as { id: unknown }).id
            : undefined;
        const params = request.params as Record<string, string | undefined>;
        const candidate =
          typeof fromBody === 'string'
            ? fromBody
            : (params.id ?? params.reviewId ?? params.photoId);
        this.prisma.shopActivity
          .create({
            data: {
              shopId: actor.shopId,
              actorId: actor.userId,
              memberId: actor.memberId,
              actorName: actor.name.slice(0, 60),
              action,
              targetId: candidate && UUID.test(candidate) ? candidate : null,
            },
          })
          .catch((error: unknown) =>
            this.logger.warn(`activity log failed: ${String(error)}`),
          );
      }),
    );
  }
}
