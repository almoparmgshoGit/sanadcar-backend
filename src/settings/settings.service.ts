import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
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
export type PublicSettings = Omit<PlatformSettings, 'smsApiKeyEnc' | 'telrAuthKeyEnc' | 'telrApiKeyEnc' | 'telrRemoteKeyEnc' | 'telrAdviceKeyEnc'>;

export const TELR_KEYS = ['authKey', 'apiKey', 'remoteKey', 'adviceKey'] as const;
export type TelrKey = (typeof TELR_KEYS)[number];
const TELR_COLUMNS = {
  authKey: ['telrAuthKeyEnc', 'telrAuthKeyLast4'],
  apiKey: ['telrApiKeyEnc', 'telrApiKeyLast4'],
  remoteKey: ['telrRemoteKeyEnc', 'telrRemoteKeyLast4'],
  adviceKey: ['telrAdviceKeyEnc', 'telrAdviceKeyLast4'],
} as const satisfies Record<TelrKey, readonly [keyof PlatformSettings, keyof PlatformSettings]>;
/** Bound as AAD per key: a ciphertext can't be moved to another key's column. */
const telrContext = (key: TelrKey) => `platform-settings:telr-${key}`;

/** Decrypted Telr settings. Server-side use only: never returned by the API. */
export type TelrConfig = {
  storeId: string;
  testMode: boolean;
  cardRefunds: boolean;
} & Record<TelrKey, string | null>;

export type PaymentProvider = 'mock' | 'telr';

/** Dashboard change to Telr. A key: a new value, null = remove it, undefined = keep it. Provider and URLs: null = use the server env. */
export type TelrPatch = {
  storeId?: string;
  testMode?: boolean;
  cardRefunds?: boolean;
  provider?: PaymentProvider | null;
  publicWebUrl?: string | null;
  publicApiUrl?: string | null;
} & Partial<Record<TelrKey, string | null>>;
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
    | 'mapsProvider'
    | 'googleMapsKey'
    | 'googleMapId'
    | 'mapboxToken'
    | 'mapboxStyle'
  >
>;

export const MAPS_PROVIDERS = ['osm', 'google', 'mapbox'] as const;
export type MapsProvider = (typeof MAPS_PROVIDERS)[number];
export const DEFAULT_MAPBOX_STYLE = 'mapbox://styles/mapbox/streets-v12';

/** Map settings every client may know. Only the chosen provider's public keys are sent. */
export type PublicMaps =
  | { provider: 'osm' }
  | { provider: 'google'; google: { key: string; mapId: string | null } }
  | { provider: 'mapbox'; mapbox: { token: string; style: string } };

/** The fields a provider needs before it can be switched on (empty list = ready). */
export function missingMapsFields(s: Pick<PlatformSettings, 'mapsProvider' | 'googleMapsKey' | 'mapboxToken'>): string[] {
  if (s.mapsProvider === 'google' && !s.googleMapsKey) return ['googleMapsKey'];
  if (s.mapsProvider === 'mapbox' && !s.mapboxToken) return ['mapboxToken'];
  return [];
}

export function publicMaps(s: PlatformSettings): PublicMaps {
  // A provider without its key falls back to the free map rather than a broken one.
  if (s.mapsProvider === 'google' && s.googleMapsKey) {
    return { provider: 'google', google: { key: s.googleMapsKey, mapId: s.googleMapId || null } };
  }
  if (s.mapsProvider === 'mapbox' && s.mapboxToken) {
    return { provider: 'mapbox', mapbox: { token: s.mapboxToken, style: s.mapboxStyle || DEFAULT_MAPBOX_STYLE } };
  }
  return { provider: 'osm' };
}

@Injectable()
export class SettingsService {
  private cached: { value: PlatformSettings; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: FieldCryptoService,
    config: ConfigService<Env, true>,
  ) {
    const trim = (url: string | undefined) => (url ? url.replace(/\/+$/, '') : null);
    this.env = {
      provider: config.get('PAYMENT_PROVIDER', { infer: true }),
      web: trim(config.get('PUBLIC_WEB_URL', { infer: true })),
      api: trim(config.get('PUBLIC_API_URL', { infer: true })),
    };
    this.mockAllowed = config.get('NODE_ENV', { infer: true }) !== 'production' || config.get('ALLOW_MOCK_PROVIDERS', { infer: true });
  }

  /** Server env fallbacks for what the dashboard can set (payment gateway, public URLs). */
  private readonly env: { provider: PaymentProvider; web: string | null; api: string | null };
  /** The demo payment provider runs only in development, or where the env allows mock providers. */
  readonly mockAllowed: boolean;

  /** The payment gateway in use: the dashboard choice, else PAYMENT_PROVIDER. */
  async paymentProvider(): Promise<PaymentProvider> {
    const s = await this.get();
    return s.paymentProvider === 'telr' || s.paymentProvider === 'mock' ? s.paymentProvider : this.env.provider;
  }

  /** Public base URLs (no trailing slash): the dashboard values, else PUBLIC_WEB_URL / PUBLIC_API_URL. */
  async publicUrls(): Promise<{ web: string | null; api: string | null }> {
    const s = await this.get();
    return { web: s.publicWebUrl ?? this.env.web, api: s.publicApiUrl ?? this.env.api };
  }

  /** The env values the dashboard shows as defaults. */
  envDefaults() {
    return this.env;
  }

  async get(): Promise<PlatformSettings> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    // The row is created by the migration; upsert keeps a fresh database working too.
    const value = await this.prisma.platformSettings.upsert({ where: { id: SETTINGS_ID }, create: {}, update: {} });
    this.cached = { value, at: Date.now() };
    return value;
  }

  async update(patch: SettingsPatch, staffId: string): Promise<PlatformSettings> {
    // A map provider can't be switched on (or left on) without its key.
    const missing = missingMapsFields({ ...(await this.get()), ...patch });
    if (missing.length) throw new BadRequestException({ message: 'maps_incomplete', fields: missing });
    const value = await this.prisma.platformSettings.update({
      where: { id: SETTINGS_ID },
      data: { ...patch, updatedById: staffId },
    });
    this.cached = { value, at: Date.now() };
    return value;
  }

  /** The settings for the dashboard: the encrypted keys are removed, never sent anywhere. */
  async getPublic(): Promise<PublicSettings> {
    const { smsApiKeyEnc: _sms, telrAuthKeyEnc: _a, telrApiKeyEnc: _b, telrRemoteKeyEnc: _c, telrAdviceKeyEnc: _d, ...rest } = await this.get();
    return rest;
  }

  async telrConfig(): Promise<TelrConfig> {
    const s = await this.get();
    const keys = Object.fromEntries(
      TELR_KEYS.map((k) => {
        const enc = s[TELR_COLUMNS[k][0]] as string | null;
        return [k, enc ? this.crypto.decrypt(enc, telrContext(k)) : null];
      }),
    ) as Record<TelrKey, string | null>;
    return { storeId: s.telrStoreId, testMode: s.telrTestMode, cardRefunds: s.telrCardRefunds, ...keys };
  }

  async updateTelr(patch: TelrPatch, staffId: string): Promise<void> {
    const data: Record<string, unknown> = { updatedById: staffId };
    if (patch.storeId !== undefined) data.telrStoreId = patch.storeId;
    if (patch.testMode !== undefined) data.telrTestMode = patch.testMode;
    if (patch.cardRefunds !== undefined) data.telrCardRefunds = patch.cardRefunds;
    if (patch.provider !== undefined) data.paymentProvider = patch.provider;
    if (patch.publicWebUrl !== undefined) data.publicWebUrl = patch.publicWebUrl;
    if (patch.publicApiUrl !== undefined) data.publicApiUrl = patch.publicApiUrl;
    for (const k of TELR_KEYS) {
      const value = patch[k];
      if (value === undefined) continue;
      const [encCol, last4Col] = TELR_COLUMNS[k];
      data[encCol] = value === null ? null : this.crypto.encrypt(value, telrContext(k));
      data[last4Col] = value === null ? null : value.slice(-4);
    }
    const value = await this.prisma.platformSettings.update({ where: { id: SETTINGS_ID }, data });
    this.cached = { value, at: Date.now() };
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
    const { web } = await this.publicUrls();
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
      /** Which map to draw, with its public key. */
      maps: { ...publicMaps(s), webOrigin: web ? new URL(web).origin : null },
    };
  }
}

/** Integer commission in halalas (rounded half up). */
export const commissionOf = (halalas: number, bps: number) => Math.round((halalas * bps) / 10_000);
