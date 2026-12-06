import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { AuthUser } from '../common/auth/auth-user.js';
import { CurrentUser } from '../common/auth/decorators.js';
import { CurrentShop, ShopAccess, ShopActivity, type ShopActor } from '../common/auth/shop.js';
import { uuidSchema } from '../common/validation.js';
import {
  activityQuerySchema,
  inviteMemberSchema,
  updateMemberSchema,
  type ActivityQuery,
  type InviteMemberDto,
  type UpdateMemberDto,
} from './shop-team.schemas.js';
import { ShopTeamService } from './shop-team.service.js';

/** The owner manages the shop's employees. Owner-only: managing staff is never delegated. */
@Controller('trader/team')
class ShopTeamController {
  constructor(private readonly team: ShopTeamService) {}

  @ShopAccess('owner')
  @Get()
  list(@CurrentShop() shop: ShopActor) {
    return this.team.list(shop);
  }

  // Declared before ':id' so "activity" isn't parsed as an employee id.
  @ShopAccess('owner')
  @Get('activity')
  activity(@CurrentShop() shop: ShopActor, @Query({ schema: activityQuerySchema }) q: ActivityQuery) {
    return this.team.activity(shop, q);
  }

  @ShopAccess('owner')
  @Get(':id')
  get(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    return this.team.get(shop, id);
  }

  /** Throttled: each invitation may notify an account. */
  @ShopAccess('owner')
  @ShopActivity('team.invite')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  invite(@CurrentShop() shop: ShopActor, @Body({ schema: inviteMemberSchema }) dto: InviteMemberDto) {
    return this.team.invite(shop, dto);
  }

  @ShopAccess('owner')
  @ShopActivity('team.update')
  @Patch(':id')
  update(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string, @Body({ schema: updateMemberSchema }) dto: UpdateMemberDto) {
    return this.team.update(shop, id, dto);
  }

  @ShopAccess('owner')
  @ShopActivity('team.suspend')
  @Post(':id/suspend')
  @HttpCode(200)
  suspend(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    return this.team.setSuspended(shop, id, true);
  }

  @ShopAccess('owner')
  @ShopActivity('team.activate')
  @Post(':id/activate')
  @HttpCode(200)
  activate(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    return this.team.setSuspended(shop, id, false);
  }

  @ShopAccess('owner')
  @ShopActivity('team.remove')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentShop() shop: ShopActor, @Param('id', { schema: uuidSchema }) id: string) {
    await this.team.remove(shop, id);
  }
}

/** Shop mode: who the caller is in the shop and what they may do (owner or employee). */
@Controller('trader/access')
class ShopAccessController {
  constructor(private readonly team: ShopTeamService) {}

  @ShopAccess('member')
  @Get()
  get(@CurrentShop() shop: ShopActor) {
    return this.team.access(shop);
  }
}

/** The signed-in account as an employee: invitations and the current job. Any account type. */
@Controller('me/job')
class MyJobController {
  constructor(private readonly team: ShopTeamService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.team.myJob(user.id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('invitations/:id/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    return this.team.accept(user.id, id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('invitations/:id/decline')
  @HttpCode(204)
  async decline(@CurrentUser() user: AuthUser, @Param('id', { schema: uuidSchema }) id: string) {
    await this.team.decline(user.id, id);
  }

  @Post('leave')
  @HttpCode(204)
  async leave(@CurrentUser() user: AuthUser) {
    await this.team.leave(user.id);
  }
}

@Module({
  controllers: [ShopTeamController, ShopAccessController, MyJobController],
  providers: [ShopTeamService],
})
export class ShopTeamModule {}
