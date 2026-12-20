import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { API_PREFIX } from '../common/constants.js';
import type { PaymentMethod } from '../generated/prisma/client.js';
import { SettingsService, type TelrConfig } from '../settings/settings.service.js';
import { TelrClient, type TelrCustomer, type TelrOrderStatus } from './telr.client.js';

export type ChargeResult = { ok: true; transactionId: string } | { ok: false; reason: string };

/** Where the customer completes the payment. */
export type Checkout = { kind: 'redirect'; url: string } | { kind: 'sdk'; tokenUrl: string; orderUrl: string };

/** web = Telr hosted page in the browser; app = the Telr native SDK (Tabby still opens the hosted page). */
export type PaymentChannel = 'web' | 'app';

/** The app pays in the native SDK, except Tabby and builds without the SDK (they open the hosted page). */
export const usesSdk = (channel: PaymentChannel, method: PaymentMethod, appHasSdk: boolean) => channel === 'app' && appHasSdk && method !== 'TABBY';

export type StartInput = {
  paymentId: string;
  /** Halalas to charge (the non-wallet part), from the DB. */
  amount: number;
  method: Exclude<PaymentMethod, 'WALLET'>;
  channel: PaymentChannel;
  /** The app build includes the Telr native SDK. */
  appHasSdk: boolean;
  description: string;
  customer: TelrCustomer;
  /** Where Telr's hosted page sends the customer back (any outcome); the page then asks the API. */
  returnUrl: string;
};

export type StartResult =
  | { kind: 'done'; result: ChargeResult }
  | { kind: 'checkout'; provider: 'telr'; ref: string; test: boolean; checkout: Checkout };

/** A pending gateway payment as stored. */
export type PendingPayment = {
  id: string;
  amount: number;
  walletAmount: number;
  providerRef: string;
  providerTest: boolean;
  checkout: unknown;
};

/**
 * - final: the payment is settled one way or the other (finalise it).
 * - pending: the customer hasn't finished. held: authorised but not captured (never auto-failed).
 */
export type GatewayStatus = { kind: 'final'; result: ChargeResult } | { kind: 'pending' } | { kind: 'held' };

/** Hosted page panel per method (Telr: "card" covers mada and credit cards). */
const PANELS: Record<StartInput['method'], string> = { APPLEPAY: 'applepay', MADA: 'card', CARD: 'card', TABBY: 'tabby' };

/**
 * Payment provider boundary.
 *  - mock (demo): settles at once. Refused in production unless ALLOW_MOCK_PROVIDERS=true.
 *  The provider and the public URLs come from the dashboard (Settings → Payment gateway), else the server env.
 *  - telr: creates a Telr order and returns where the customer pays; the outcome is read back from Telr.
 * Rules:
 *  - The amount sent to Telr is the server-computed amount from the DB, never the client's.
 *  - Payment status comes ONLY from Telr (server-to-server check), with amount, currency, our payment id
 *    (cart id) and the test flag re-checked — never from the app, the browser or a return URL.
 *  - Our payment id is Telr's cart id (unique per order).
 */
@Injectable()
export class PaymentGateway {
  private readonly logger = new Logger(PaymentGateway.name);
  constructor(
    private readonly settings: SettingsService,
    private readonly telr: TelrClient,
  ) {}

  /** The gateway in use (dashboard choice, else the server env). */
  provider() {
    return this.settings.paymentProvider();
  }

  /** The webhook URL to paste in Telr's "Transaction advice" settings (null without the API's public URL). */
  async adviceUrl() {
    const { api } = await this.settings.publicUrls();
    return api ? `${new URL(api).origin}/${API_PREFIX}/payments/telr/advice` : null;
  }

  /** The website's host name (Telr's placeholder email and test return pages). */
  private async webHost() {
    const { web } = await this.settings.publicUrls();
    return web ? new URL(web).hostname : null;
  }

  /** Refuses (before anything is reserved) when the gateway can't take this payment. */
  async ensureReady(channel: PaymentChannel, method: StartInput['method'], appHasSdk = true) {
    if ((await this.provider()) !== 'telr') {
      if (!this.settings.mockAllowed) throw new ServiceUnavailableException('Online payment is not available right now');
      return;
    }
    const c = await this.settings.telrConfig();
    const needsSdk = usesSdk(channel, method, appHasSdk);
    if (!needsSdk && !(await this.settings.publicUrls()).web) throw new ServiceUnavailableException('Online payment is not available right now');
    if (!c.storeId || !(needsSdk ? c.apiKey : c.authKey)) {
      throw new ServiceUnavailableException('Online payment is not available right now');
    }
  }

  async start(input: StartInput): Promise<StartResult> {
    if ((await this.provider()) === 'mock') {
      if (!this.settings.mockAllowed) throw new ServiceUnavailableException('Online payment is not available right now');
      return { kind: 'done', result: await mockCharge(input.method) };
    }
    const host = await this.webHost();

    const c = await this.settings.telrConfig();
    const order = {
      cartId: input.paymentId,
      amount: input.amount,
      description: input.description,
      test: c.testMode,
      customer: { ...input.customer, email: input.customer.email ?? fallbackEmail(host) },
      webhookUrl: await this.adviceUrl(),
    };
    if (usesSdk(input.channel, input.method, input.appHasSdk)) {
      const created = await this.telr.createSdkOrder(sdkCreds(c), order);
      return { kind: 'checkout', provider: 'telr', ref: created.ref, test: c.testMode, checkout: { kind: 'sdk', tokenUrl: created.tokenUrl, orderUrl: created.orderUrl } };
    }
    const sep = input.returnUrl.includes('?') ? '&' : '?';
    const created = await this.telr.createHostedOrder(hostedCreds(c), {
      ...order,
      panels: PANELS[input.method],
      returnUrls: {
        authorised: `${input.returnUrl}${sep}outcome=authorised`,
        declined: `${input.returnUrl}${sep}outcome=declined`,
        cancelled: `${input.returnUrl}${sep}outcome=cancelled`,
      },
    });
    return { kind: 'checkout', provider: 'telr', ref: created.ref, test: c.testMode, checkout: { kind: 'redirect', url: created.url } };
  }

  /** Asks Telr where a pending payment stands, and checks Telr's record against ours. */
  async status(payment: PendingPayment): Promise<GatewayStatus> {
    const c = await this.settings.telrConfig();
    const checkout = payment.checkout as Checkout | null;
    const status = checkout?.kind === 'sdk' ? await this.telr.getSdkOrder(sdkCreds(c), payment.providerRef) : await this.telr.checkHostedOrder(hostedCreds(c), payment.providerRef);
    return this.judge(payment, status);
  }

  /** Refunds part of a captured payment to the card. */
  async refundToCard(input: { transactionRef: string; amount: number; test: boolean }) {
    const c = await this.settings.telrConfig();
    if (!c.cardRefunds || !c.storeId || !c.remoteKey) throw new ServiceUnavailableException('Card refunds are not enabled');
    return this.telr.refund({ storeId: c.storeId, remoteKey: c.remoteKey }, input);
  }

  /**
   * Dashboard "test connection": creates a 1 SAR order in Telr TEST mode with each configured key (nothing is
   * charged; the order is never paid and expires). Proves the store ID and keys are accepted.
   */
  async testConnection(): Promise<Record<'hosted' | 'sdk', { ok: boolean; message: string } | null>> {
    const c = await this.settings.telrConfig();
    const host = await this.webHost();
    const order = {
      cartId: `test-${randomUUID()}`,
      amount: 100,
      description: 'Sanad Car connection test',
      test: true,
      customer: { name: null, email: fallbackEmail(host) ?? 'no-reply@example.com', phone: null, city: null },
      webhookUrl: null,
    };
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        return { ok: true, message: 'ok' };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message.slice(0, 200) : 'error' };
      }
    };
    const back = host ? `https://${host}/` : 'https://example.com/';
    return {
      hosted:
        c.storeId && c.authKey
          ? await run(() =>
              this.telr.createHostedOrder(
                { storeId: c.storeId, authKey: c.authKey! },
                { ...order, panels: null, returnUrls: { authorised: back, declined: back, cancelled: back } },
              ),
            )
          : null,
      sdk: c.storeId && c.apiKey ? await run(() => this.telr.createSdkOrder({ storeId: c.storeId, apiKey: c.apiKey! }, order)) : null,
    };
  }

  /** Checks a Telr transaction advice signature. False when no advice key is set. */
  async verifyAdvice(fields: Record<string, string | undefined>) {
    const { adviceKey } = await this.settings.telrConfig();
    return adviceKey ? this.telr.verifyAdvice(adviceKey, fields) : false;
  }

  private judge(payment: PendingPayment, s: TelrOrderStatus): GatewayStatus {
    if (s.state === 'pending') return { kind: 'pending' };
    if (s.state === 'failed') return { kind: 'final', result: { ok: false, reason: reasonOf(s.text) } };
    const expected = payment.amount - payment.walletAmount;
    const mismatch = [
      s.amount !== expected && `amount ${s.amount} != ${expected}`,
      s.currency !== null && s.currency.toUpperCase() !== 'SAR' && `currency ${s.currency}`,
      s.cartId !== null && s.cartId !== payment.id && 'cart id',
      s.test !== null && s.test !== payment.providerTest && `test ${s.test}`,
    ].filter(Boolean);
    if (mismatch.length) {
      // Never mark as paid on a record that doesn't match ours. Staff must look at it in Telr.
      this.logger.error(`Telr order ${payment.providerRef} for payment ${payment.id} does not match: ${mismatch.join(', ')}`);
      return { kind: 'final', result: { ok: false, reason: 'verification_failed' } };
    }
    if (s.state === 'held') return { kind: 'held' };
    // The order ref stands in when Telr didn't give the transaction ref (card refunds then need it from the webhook).
    return { kind: 'final', result: { ok: true, transactionId: s.transactionRef ?? payment.providerRef } };
  }

}

/** Telr's Payments API requires an email; most customers sign up with a phone only. */
const fallbackEmail = (host: string | null) => (host ? `no-reply@${host}` : null);

const hostedCreds = (c: TelrConfig) => {
  if (!c.storeId || !c.authKey) throw new ServiceUnavailableException('Online payment is not available right now');
  return { storeId: c.storeId, authKey: c.authKey };
};

const sdkCreds = (c: TelrConfig) => {
  if (!c.storeId || !c.apiKey) throw new ServiceUnavailableException('Online payment is not available right now');
  return { storeId: c.storeId, apiKey: c.apiKey };
};

/** Short machine-readable failure reason from Telr's status text ("Declined" → "declined"). */
const reasonOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 60) || 'declined';

async function mockCharge(method: PaymentMethod): Promise<ChargeResult> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  // DEMO parity with the mobile app's mock: the credit card method always fails.
  if (method === 'CARD') return { ok: false, reason: 'card_declined' };
  return { ok: true, transactionId: `TX-${randomInt(1_000_000, 10_000_000)}` };
}
