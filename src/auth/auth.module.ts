import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { AuthenticaClient } from './authentica.client.js';
import { OtpService } from './otp.service.js';
import { PasswordService } from './password.service.js';
import { SmsOtpService } from './sms-otp.service.js';
import { TokenService } from './token.service.js';

@Module({
  controllers: [AuthController],
  providers: [AuthService, TokenService, PasswordService, OtpService, AuthenticaClient, SmsOtpService, AuthGuard],
  exports: [TokenService, AuthGuard, PasswordService, SmsOtpService],
})
export class AuthModule {}
