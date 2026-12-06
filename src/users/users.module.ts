import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ShopsModule } from '../shops/shops.module.js';
import { AccountService } from './account.service.js';
import { ProfileService } from './profile.service.js';
import { UsersController } from './users.controller.js';

@Module({
  imports: [AuthModule, ShopsModule],
  controllers: [UsersController],
  providers: [AccountService, ProfileService],
})
export class UsersModule {}
