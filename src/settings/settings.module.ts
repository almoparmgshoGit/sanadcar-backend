import { Controller, Get, Global, Module } from '@nestjs/common';
import { Public } from '../common/auth/decorators.js';
import { FieldCryptoService } from '../common/crypto/field-crypto.service.js';
import { SettingsService } from './settings.service.js';

/** Public, read-only app configuration (no secrets, no internal rates). */
@Controller('config')
class PublicConfigController {
  constructor(private readonly settings: SettingsService) {}

  @Public()
  @Get()
  config() {
    return this.settings.publicConfig();
  }
}

@Global()
@Module({
  controllers: [PublicConfigController],
  providers: [SettingsService, FieldCryptoService],
  exports: [SettingsService, FieldCryptoService],
})
export class SettingsModule {}
