import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { OtpService } from './otp.service.js';
import { PasswordService } from './password.service.js';
import { TokenService } from './token.service.js';
import { WhatsappClient } from './whatsapp.client.js';
import { WhatsappController } from './whatsapp.controller.js';
import { WhatsappOtpService } from './whatsapp-otp.service.js';

@Module({
  controllers: [AuthController, WhatsappController],
  providers: [AuthService, TokenService, PasswordService, OtpService, WhatsappClient, WhatsappOtpService, AuthGuard],
  exports: [TokenService, AuthGuard, PasswordService, WhatsappOtpService, WhatsappClient],
})
export class AuthModule {}
