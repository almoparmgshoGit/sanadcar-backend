import { Injectable } from '@nestjs/common';
import { FieldCryptoService } from '../common/crypto/field-crypto.service.js';
import type { PaymentMethod, PlatformSettings } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const SETTINGS_ID = 'platform';
/** Bound as AAD: the encrypted key can't be copied into another column or row. */
const SMS_KEY_CONTEXT = 'platform-settings:sms-api-key';

/** Everything needed to send and check codes through the SMS provider. */
export type SmsProviderConfig = { apiKey: string; templateId: number | null; codeLength: number };

/** Dashboard change to the SMS provider. apiKey: a new key, null = remove it, undefined = keep it. */
export type SmsProviderPatch = { apiKey?: string | null; templateId?: number | null; codeLength?: number };

/** The settings row without secrets: what the dashboard may receive. */
export type PublicSettings = Omit<PlatformSettings, 'smsApiKeyEnc'>;
/** Short cache: settings are read on hot paths (payments, payouts) but change rarely. */
const CACHE_MS = 30_000;

export type SettingsPatch = Partial<
  Pick<
    PlatformSettings,
    | 'supportEmail'
    | 'supportPhone'
    | 'supportWhatsapp'
    | 'termsUrl'
    | 'privacyUrl'
    | 'commissionBps'
    | 'vatEnabled'
    | 'vatBps'
    | 'payoutCycle'
    | 'minPayout'
    | 'defaultDueDays'
    | 'overdueReminders'
    | 'payApplePay'
    | 'payMada'
    | 'payCard'
    | 'payTabby'
    | 'otpDevMode'
  >
>;

@Injectable()
export class SettingsService {
  private cached: { value: PlatformSettings; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: FieldCryptoService,
  ) {}

  async get(): Promise<PlatformSettings> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    // The row is created by the migration; upsert keeps a fresh database working too.
    const value = await this.prisma.platformSettings.upsert({ where: { id: SETTINGS_ID }, create: {}, update: {} });
    this.cached = { value, at: Date.now() };
    return value;
  }

  async update(patch: SettingsPatch, staffId: string): Promise<PlatformSettings> {
    const value = await this.prisma.platformSettings.update({
      where: { id: SETTINGS_ID },
      data: { ...patch, updatedById: staffId },
    });
    this.cached = { value, at: Date.now() };
    return value;
  }

  /** The settings for the dashboard: the encrypted key is removed, never sent anywhere. */
  async getPublic(): Promise<PublicSettings> {
    const { smsApiKeyEnc: _secret, ...rest } = await this.get();
    return rest;
  }

  /** Decrypted provider settings, or null when no key is set. Server-side use only. */
  async smsProvider(): Promise<SmsProviderConfig | null> {
    const s = await this.get();
    if (!s.smsApiKeyEnc) return null;
    return { apiKey: this.crypto.decrypt(s.smsApiKeyEnc, SMS_KEY_CONTEXT), templateId: s.smsTemplateId, codeLength: s.smsCodeLength };
  }

  async updateSmsProvider(patch: SmsProviderPatch, staffId: string): Promise<void> {
    const keyData =
      patch.apiKey === undefined
        ? {}
        : patch.apiKey === null
          ? { smsApiKeyEnc: null, smsApiKeyLast4: null }
          : { smsApiKeyEnc: this.crypto.encrypt(patch.apiKey, SMS_KEY_CONTEXT), smsApiKeyLast4: patch.apiKey.slice(-4) };
    const value = await this.prisma.platformSettings.update({
      where: { id: SETTINGS_ID },
      data: {
        ...keyData,
        ...(patch.templateId !== undefined && { smsTemplateId: patch.templateId }),
        ...(patch.codeLength !== undefined && { smsCodeLength: patch.codeLength }),
        updatedById: staffId,
      },
    });
    this.cached = { value, at: Date.now() };
  }

  async commissionBps() {
    return (await this.get()).commissionBps;
  }

  /** VAT rate for new invoices, in basis points (0 when VAT is switched off). */
  async vatBps() {
    const s = await this.get();
    return s.vatEnabled ? s.vatBps : 0;
  }

  async isMethodEnabled(method: PaymentMethod) {
    const s = await this.get();
    // The wallet is internal balance, not a provider: always available.
    return { APPLEPAY: s.payApplePay, MADA: s.payMada, CARD: s.payCard, TABBY: s.payTabby, WALLET: true }[method];
  }

  /** What the mobile app may know: support channels, policies and enabled payment methods. */
  async publicConfig() {
    const s = await this.get();
    return {
      support: { email: s.supportEmail || null, phone: s.supportPhone || null, whatsapp: s.supportWhatsapp || null },
      termsUrl: s.termsUrl || null,
      privacyUrl: s.privacyUrl || null,
      paymentMethods: [
        s.payApplePay && 'applepay',
        s.payMada && 'mada',
        s.payCard && 'card',
        s.payTabby && 'tabby',
      ].filter(Boolean) as string[],
      defaultDueDays: s.defaultDueDays,
      /** VAT on new invoices: percent (0 = no VAT). Lets the app preview totals; the server is authoritative. */
      vatPct: (s.vatEnabled ? s.vatBps : 0) / 100,
    };
  }
}

/** Integer commission in halalas (rounded half up). */
export const commissionOf = (halalas: number, bps: number) => Math.round((halalas * bps) / 10_000);
