import { Injectable } from '@nestjs/common';
import type { PaymentMethod, PlatformSettings } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const SETTINGS_ID = 'platform';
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

  constructor(private readonly prisma: PrismaService) {}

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

  async commissionBps() {
    return (await this.get()).commissionBps;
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
    };
  }
}

/** Integer commission in halalas (rounded half up). */
export const commissionOf = (halalas: number, bps: number) => Math.round((halalas * bps) / 10_000);
