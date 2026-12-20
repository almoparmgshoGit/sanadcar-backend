import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { SettingsService, TelrConfig } from '../settings/settings.service.js';
import { PaymentGateway } from './payment-gateway.js';
import { TelrClient, fromMajor, toMajor } from './telr.client.js';

const CREDS = { storeId: '12345', authKey: 'auth-key-1', apiKey: 'api-key-1' };
const PAYMENT_ID = '0b9a2f4e-5c1d-4e8f-9a7b-3c2d1e0f9a8b';

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe('amount conversion', () => {
  it('halalas ↔ Telr major units, integer maths only', () => {
    expect(toMajor(11_500)).toBe('115.00');
    expect(toMajor(1_050)).toBe('10.50');
    expect(toMajor(7)).toBe('0.07');
    expect(fromMajor('115.00')).toBe(11_500);
    expect(fromMajor('10.5')).toBe(1_050);
    expect(fromMajor(10.5)).toBe(1_050);
    expect(fromMajor('150')).toBe(15_000);
    expect(fromMajor('1e3')).toBeNull();
    expect(fromMajor('-5.00')).toBeNull();
    expect(() => toMajor(1.5)).toThrow();
  });
});

describe('TelrClient', () => {
  const telr = new TelrClient();

  it('creates a hosted order with the store id and key in the body, amount as a string', async () => {
    const fetch = mockFetch(200, { method: 'create', order: { ref: 'REF1', url: 'https://secure.telr.com/gateway/process.html?o=REF1' } });
    const out = await telr.createHostedOrder(CREDS, {
      cartId: PAYMENT_ID,
      amount: 11_500,
      description: 'x',
      test: true,
      customer: { name: 'محمد أحمد', email: null, phone: '966500000000', city: null },
      webhookUrl: 'https://api.example/api/v1/payments/telr/advice',
      panels: 'card',
      returnUrls: { authorised: 'https://w/a', declined: 'https://w/d', cancelled: 'https://w/c' },
    });
    expect(out).toEqual({ ref: 'REF1', url: 'https://secure.telr.com/gateway/process.html?o=REF1' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://secure.telr.com/gateway/order.json');
    expect(init.redirect).toBe('manual');
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ method: 'create', store: 12345, authkey: 'auth-key-1', order: { cartid: PAYMENT_ID, amount: '115.00', currency: 'SAR', test: '1' }, panels: 'card' });
    expect(sent.customer.name).toEqual({ forenames: 'محمد', surname: 'أحمد' });
  });

  it('refuses a payment page URL on another host', async () => {
    mockFetch(200, { order: { ref: 'REF1', url: 'https://evil.example/pay' } });
    await expect(
      telr.createHostedOrder(CREDS, {
        cartId: PAYMENT_ID, amount: 100, description: 'x', test: true,
        customer: { name: null, email: null, phone: null, city: null }, webhookUrl: null, panels: null,
        returnUrls: { authorised: 'a', declined: 'd', cancelled: 'c' },
      }),
    ).rejects.toThrow();
  });

  it('maps classic order status codes', async () => {
    const check = async (code: number) => {
      mockFetch(200, { order: { ref: 'R', cartid: PAYMENT_ID, amount: '115.00', currency: 'SAR', test: 1, status: { code, text: 't' } } });
      return (await telr.checkHostedOrder(CREDS, 'R')).state;
    };
    expect(await check(3)).toBe('paid');
    expect(await check(2)).toBe('held');
    expect(await check(1)).toBe('pending');
    expect(await check(4)).toBe('pending');
    expect(await check(-1)).toBe('failed');
    expect(await check(-3)).toBe('failed');
  });

  it('uses Basic auth (store id : API key) for the Payments API and reads the transaction ref', async () => {
    const fetch = mockFetch(200, {
      ref: 'R2', status: 'PAID', cartId: PAYMENT_ID, amount: { value: 115, currency: 'SAR' },
      payments: [{ status: 'D', reference: 'X' }, { status: 'A', reference: 'T-99' }],
    });
    const s = await telr.getSdkOrder(CREDS, 'R2');
    expect(s).toMatchObject({ state: 'paid', amount: 11_500, transactionRef: 'T-99', cartId: PAYMENT_ID });
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('12345:api-key-1').toString('base64')}`);
    expect(init.body).toBeUndefined();
  });

  it('accepts only an authorised remote refund', async () => {
    mockFetch(200, '<remote><auth><status>A</status><code>1</code><message>Authorised</message><tranref>RF1</tranref></auth></remote>');
    await expect(telr.refund({ storeId: '1', remoteKey: 'k' }, { transactionRef: 'T1', amount: 500, test: true })).resolves.toEqual({ ref: 'RF1' });
    mockFetch(200, '<remote><auth><status>D</status><message>Not authorised</message><tranref>X</tranref></auth></remote>');
    await expect(telr.refund({ storeId: '1', remoteKey: 'k' }, { transactionRef: 'T1', amount: 500, test: true })).rejects.toThrow(/refused/);
  });

  it('escapes values in the refund XML', async () => {
    const fetch = mockFetch(200, '<remote><auth><status>A</status><tranref>RF1</tranref></auth></remote>');
    await telr.refund({ storeId: '1', remoteKey: 'a<b>&' }, { transactionRef: 'T1', amount: 500, test: false });
    const body = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string;
    expect(body).toContain('<key>a&lt;b&gt;&amp;</key>');
    expect(body).toContain('<amount>5.00</amount>');
  });

  it('verifies the transaction advice signature (tran_check)', () => {
    const fields: Record<string, string> = {
      tran_store: '12345', tran_type: 'sale', tran_class: 'ecom', tran_test: '1', tran_ref: 'T1', tran_prevref: '',
      tran_firstref: 'T1', tran_currency: 'SAR', tran_amount: '115.00', tran_cartid: PAYMENT_ID, tran_desc: 'x',
      tran_status: 'A', tran_authcode: '123', tran_authmessage: 'Authorised',
    };
    const order = ['tran_store', 'tran_type', 'tran_class', 'tran_test', 'tran_ref', 'tran_prevref', 'tran_firstref', 'tran_currency', 'tran_amount', 'tran_cartid', 'tran_desc', 'tran_status', 'tran_authcode', 'tran_authmessage'];
    const check = createHash('sha1').update(['secret', ...order.map((k) => fields[k])].join(':')).digest('hex');
    expect(telr.verifyAdvice('secret', { ...fields, tran_check: check.toUpperCase() })).toBe(true);
    expect(telr.verifyAdvice('secret', { ...fields, tran_amount: '1.00', tran_check: check })).toBe(false);
    expect(telr.verifyAdvice('other', { ...fields, tran_check: check })).toBe(false);
    expect(telr.verifyAdvice('secret', { ...fields, tran_check: 'nope' })).toBe(false);
  });
});

describe('PaymentGateway.status (Telr record vs ours)', () => {
  const config = { get: (k: string) => ({ PAYMENT_PROVIDER: 'telr', PUBLIC_WEB_URL: 'https://sanadcar.example' })[k] } as unknown as ConfigService<Env, true>;
  const settings = { telrConfig: async (): Promise<TelrConfig> => ({ ...CREDS, testMode: true, cardRefunds: false, remoteKey: null, adviceKey: null }) } as unknown as SettingsService;
  const payment = { id: PAYMENT_ID, amount: 15_000, walletAmount: 3_500, providerRef: 'R', providerTest: true, checkout: { kind: 'redirect', url: 'u' } };

  const statusWith = async (order: Record<string, unknown>) => {
    mockFetch(200, { order: { ref: 'R', cartid: PAYMENT_ID, currency: 'SAR', test: 1, amount: '115.00', status: { code: 3, text: 'Paid' }, ...order } });
    return new PaymentGateway(config, settings, new TelrClient()).status(payment);
  };

  it('pays only the non-wallet part, matched against the DB', async () => {
    expect(await statusWith({})).toEqual({ kind: 'final', result: { ok: true, transactionId: 'R' } });
  });

  it('never marks paid on a different amount, cart id, currency or test flag', async () => {
    for (const bad of [{ amount: '1.00' }, { cartid: 'someone-else' }, { currency: 'USD' }, { test: 0 }]) {
      expect(await statusWith(bad)).toEqual({ kind: 'final', result: { ok: false, reason: 'verification_failed' } });
    }
  });

  it('keeps pending and held orders open, fails declined ones', async () => {
    expect(await statusWith({ status: { code: 1, text: 'Pending' } })).toEqual({ kind: 'pending' });
    expect(await statusWith({ status: { code: 2, text: 'Authorised' } })).toEqual({ kind: 'held' });
    expect(await statusWith({ status: { code: -3, text: 'Declined' } })).toEqual({ kind: 'final', result: { ok: false, reason: 'declined' } });
  });
});
