import { Injectable } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

/** All documented Telr endpoints live on this host (docs.telr.com). */
const HOST = 'https://secure.telr.com';
const TIMEOUT_MS = 15_000;
const CURRENCY = 'SAR';

/** The gateway could not be reached, refused the request, or answered something unexpected. */
export class TelrError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TelrError';
  }
}

/**
 * What Telr says about an order, normalised:
 *  - paid: captured (the money is taken).
 *  - held: authorised but not captured (e.g. on hold for a fraud review): money is reserved, never auto-failed.
 *  - pending: the customer hasn't finished (or the order isn't known yet).
 *  - failed: declined, cancelled or expired.
 */
export type TelrOrderState = 'paid' | 'held' | 'pending' | 'failed';

export type TelrOrderStatus = {
  state: TelrOrderState;
  /** Telr's own wording (e.g. "Declined"), for logs and the failure reason. */
  text: string;
  /** Halalas, as Telr recorded the order (null if Telr didn't send a parsable amount). */
  amount: number | null;
  currency: string | null;
  cartId: string | null;
  test: boolean | null;
  /** The transaction reference (needed for refunds), when Telr sends it. */
  transactionRef: string | null;
};

export type TelrCustomer = {
  name: string | null;
  email: string | null;
  /** E.164 without "+", e.g. 9665XXXXXXXX. */
  phone: string | null;
  city: string | null;
};

type OrderInput = {
  /** Our payment id: unique per order, and how a callback is matched back to the payment. */
  cartId: string;
  /** Halalas: computed by the server from the invoices. */
  amount: number;
  description: string;
  test: boolean;
  customer: TelrCustomer;
  /** Telr POSTs the transaction advice here (max 2 per order). */
  webhookUrl: string | null;
};

/** Halalas → Telr's major-unit string ("10.50"). Integer maths only. */
export function toMajor(halalas: number): string {
  if (!Number.isSafeInteger(halalas) || halalas < 0) throw new Error('invalid amount');
  return `${Math.floor(halalas / 100)}.${String(halalas % 100).padStart(2, '0')}`;
}

/** Telr's amount ("150.00", "150.5", "150" or a number) → halalas, or null when it isn't a plain amount. */
export function fromMajor(value: unknown): number | null {
  const text = typeof value === 'number' ? (Number.isFinite(value) ? value.toFixed(2) : '') : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
}

/** Splits a full name into Telr's forenames / surname (both are needed or the page asks the shopper). */
function splitName(name: string | null) {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  return { forenames: parts.slice(0, -1).join(' ').slice(0, 60), surname: parts.at(-1)!.slice(0, 60) };
}

const escapeXml = (s: string) =>
  s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

/** Reads <tag>value</tag> from Telr's flat XML answer (no XML parser: no entity expansion, no XXE). */
function xmlValue(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1].replace(/&lt;|&gt;|&amp;|&apos;|&quot;/g, (e) => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&apos;': "'", '&quot;': '"' })[e]!) : null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' ? String(v) : null);

/**
 * Telr (https://docs.telr.com):
 *  - Website: the classic hosted payment page, `gateway/order.json` (method create / check). Store ID and
 *    auth key travel in the JSON body.
 *  - Mobile app: the Telr Payments API `api/v1/orders` (HTTP Basic, store ID : API key), whose links are
 *    handed to the native SDK.
 *  - Card refunds: the Remote API `gateway/remote.xml` (enabled by Telr support, separate key).
 * Requests go only to the fixed Telr host, redirects are never followed (keys can't be forwarded), and
 * error messages carry Telr's short message only — never keys or card data.
 */
@Injectable()
export class TelrClient {
  // ───────────── Hosted payment page (website) ─────────────

  async createHostedOrder(
    creds: { storeId: string; authKey: string },
    input: OrderInput & { panels: string | null; returnUrls: { authorised: string; declined: string; cancelled: string } },
  ): Promise<{ ref: string; url: string }> {
    const name = splitName(input.customer.name);
    const customer: Json = {
      ref: input.cartId,
      ...(input.customer.email && { email: input.customer.email }),
      ...(input.customer.phone && { phone: input.customer.phone }),
      ...(name && { name }),
      ...(input.customer.city && { address: { city: input.customer.city, country: 'SA' } }),
    };
    const body = await this.json('/gateway/order.json', 'POST', {
      method: 'create',
      store: Number(creds.storeId),
      authkey: creds.authKey,
      framed: 0,
      order: {
        cartid: input.cartId,
        test: input.test ? '1' : '0',
        amount: toMajor(input.amount),
        currency: CURRENCY,
        description: input.description.slice(0, 63),
      },
      return: input.returnUrls,
      customer,
      ...(input.panels && { panels: input.panels }),
      ...(input.webhookUrl && { webhooks: [{ url: input.webhookUrl }] }),
    });
    const order = obj(body.order);
    const ref = str(order.ref);
    const url = str(order.url);
    if (!ref || !url || !url.startsWith(`${HOST}/`)) throw new TelrError(200, `create refused: ${describeClassic(body)}`);
    return { ref, url };
  }

  async checkHostedOrder(creds: { storeId: string; authKey: string }, ref: string): Promise<TelrOrderStatus> {
    const body = await this.json('/gateway/order.json', 'POST', {
      method: 'check',
      store: Number(creds.storeId),
      authkey: creds.authKey,
      order: { ref },
    });
    if (body.error) throw new TelrError(200, `check refused: ${describeClassic(body)}`);
    const order = obj(body.order);
    const status = obj(order.status);
    const code = Number(status.code);
    // Order status codes: 1 Pending, 2 Authorised, 3 Paid, 4 Payment Requested, -1 Expired, -2 Cancelled, -3 Declined, -4 Replaced.
    const state: TelrOrderState = code === 3 ? 'paid' : code === 2 ? 'held' : code < 0 ? 'failed' : 'pending';
    return {
      state,
      text: str(status.text) ?? `code ${code}`,
      amount: fromMajor(order.amount),
      currency: str(order.currency),
      cartId: str(order.cartid),
      test: order.test === undefined ? null : Number(order.test) === 1,
      transactionRef: str(obj(order.transaction).ref),
    };
  }

  // ───────────── Telr Payments API (native SDK) ─────────────

  async createSdkOrder(
    creds: { storeId: string; apiKey: string },
    input: OrderInput,
  ): Promise<{ ref: string; tokenUrl: string; orderUrl: string }> {
    const [firstName, ...rest] = (input.customer.name ?? '').trim().split(/\s+/).filter(Boolean);
    const body = await this.json(
      '/api/v1/orders',
      'POST',
      {
        cartId: input.cartId,
        amount: { value: Number(toMajor(input.amount)), currency: CURRENCY },
        description: input.description.slice(0, 63),
        transactionType: 'SALE',
        test: input.test,
        customer: {
          // Required by the Payments API.
          email: input.customer.email,
          name: { firstName: firstName ?? 'Customer', lastName: rest.join(' ') || firstName || 'Customer' },
          address: { country: 'SA', ...(input.customer.city && { city: input.customer.city }) },
          ...(input.customer.phone && { phone: input.customer.phone }),
        },
        ...(input.webhookUrl && { webhooks: [{ url: input.webhookUrl }] }),
      },
      basic(creds),
    );
    const links = obj(body._links);
    const ref = str(body.ref);
    const orderUrl = str(obj(links.self).href);
    const tokenUrl = str(obj(links.auth).href);
    if (!ref || !orderUrl || !tokenUrl || !orderUrl.startsWith(`${HOST}/`) || !tokenUrl.startsWith(`${HOST}/`)) {
      throw new TelrError(200, `order refused: ${describeRest(body)}`);
    }
    return { ref, tokenUrl, orderUrl };
  }

  async getSdkOrder(creds: { storeId: string; apiKey: string }, ref: string): Promise<TelrOrderStatus> {
    const body = await this.json(`/api/v1/orders/${encodeURIComponent(ref)}`, 'GET', undefined, basic(creds));
    const status = str(body.status)?.toUpperCase() ?? '';
    if (!status) throw new TelrError(200, `order lookup refused: ${describeRest(body)}`);
    const state: TelrOrderState =
      status === 'PAID' ? 'paid' : status === 'AUTHORISED' ? 'held' : status === 'CANCELLED' || status === 'DECLINED' ? 'failed' : 'pending';
    const amount = obj(body.amount);
    const payments = Array.isArray(body.payments) ? body.payments.map(obj) : [];
    // The authorised payment of the order (status "A") carries the transaction reference.
    const approved = payments.find((p) => p.status === 'A') ?? payments.find((p) => p.status === 'H');
    return {
      state,
      text: status,
      amount: fromMajor(amount.value),
      currency: str(amount.currency),
      cartId: str(body.cartId),
      test: typeof body.test === 'boolean' ? body.test : null,
      transactionRef: str(approved?.reference),
    };
  }

  // ───────────── Remote API (card refunds) ─────────────

  /** Refunds `amount` halalas of a captured transaction to the card. Resolves only when Telr authorises it. */
  async refund(
    creds: { storeId: string; remoteKey: string },
    input: { transactionRef: string; amount: number; test: boolean },
  ): Promise<{ ref: string }> {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?><remote>' +
      `<store>${escapeXml(creds.storeId)}</store><key>${escapeXml(creds.remoteKey)}</key>` +
      `<tran><type>refund</type><class>ecom</class><currency>${CURRENCY}</currency>` +
      `<amount>${toMajor(input.amount)}</amount><ref>${escapeXml(input.transactionRef)}</ref>` +
      `<test>${input.test ? '1' : '0'}</test></tran></remote>`;
    const { status, text } = await this.request('/gateway/remote.xml', 'POST', xml, { 'Content-Type': 'application/xml; charset=utf-8', Accept: 'application/xml' });
    if (status < 200 || status >= 300) throw new TelrError(status, `refund failed (HTTP ${status})`);
    const tranStatus = xmlValue(text, 'status');
    const ref = xmlValue(text, 'tranref');
    if (tranStatus !== 'A' || !ref) {
      const message = xmlValue(text, 'message') ?? xmlValue(text, 'error') ?? 'no answer';
      throw new TelrError(status, `refund refused: ${tranStatus ?? '-'} ${message}`.slice(0, 200));
    }
    return { ref };
  }

  // ───────────── Transaction advice (webhook) ─────────────

  /**
   * Checks `tran_check`: SHA1 of the secret and these fields joined by ":" (empty string for a missing one).
   * Constant-time comparison, case-insensitive hex.
   */
  verifyAdvice(secret: string, fields: Record<string, string | undefined>): boolean {
    const posted = (fields.tran_check ?? '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(posted)) return false;
    const order = [
      'tran_store', 'tran_type', 'tran_class', 'tran_test', 'tran_ref', 'tran_prevref', 'tran_firstref',
      'tran_currency', 'tran_amount', 'tran_cartid', 'tran_desc', 'tran_status', 'tran_authcode', 'tran_authmessage',
    ];
    const expected = createHash('sha1')
      .update([secret, ...order.map((k) => fields[k] ?? '')].join(':'), 'utf8')
      .digest('hex');
    return timingSafeEqual(Buffer.from(expected), Buffer.from(posted));
  }

  // ───────────── HTTP ─────────────

  private async json(path: string, method: 'GET' | 'POST', payload?: Json, headers: Record<string, string> = {}): Promise<Json> {
    const { status, text } = await this.request(path, method, payload && JSON.stringify(payload), {
      Accept: 'application/json',
      ...(payload && { 'Content-Type': 'application/json' }),
      ...headers,
    });
    let body: Json;
    try {
      body = obj(JSON.parse(text));
    } catch {
      throw new TelrError(status, `${path}: not JSON (HTTP ${status})`);
    }
    if (status === 401 || status === 403) throw new TelrError(status, `${path}: credentials refused (HTTP ${status})`);
    if (status < 200 || status >= 300) throw new TelrError(status, `${path}: HTTP ${status} ${describeRest(body)}`);
    return body;
  }

  private async request(path: string, method: 'GET' | 'POST', body: string | undefined, headers: Record<string, string>) {
    let response: Response;
    try {
      response = await fetch(`${HOST}${path}`, {
        method,
        headers,
        ...(body !== undefined && { body }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
      const reason =
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : `network error${typeof cause === 'string' ? ` (${cause})` : ''}`;
      throw new TelrError(0, `${path}: ${reason}`);
    }
    // Bounded read: Telr's answers are small.
    const text = (await response.text()).slice(0, 100_000);
    return { status: response.status, text };
  }
}

const basic = (creds: { storeId: string; apiKey: string }) => ({
  Authorization: `Basic ${Buffer.from(`${creds.storeId}:${creds.apiKey}`).toString('base64')}`,
});

function describeClassic(body: Json) {
  const error = obj(body.error);
  const note = str(error.note);
  return `${str(error.message) ?? 'no reference'}${note ? ` (${note})` : ''}`.slice(0, 200);
}

function describeRest(body: Json) {
  const errors = Array.isArray(body.errors) ? body.errors.filter((e) => typeof e === 'string').join('; ') : '';
  return `${str(body.reason) ?? str(obj(body.error).message) ?? ''} ${errors}`.trim().slice(0, 200);
}
