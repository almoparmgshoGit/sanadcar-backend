import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env.js';

const SEND_TIMEOUT_MS = 10_000;

export const maskNumber = (n: string) => `${n.slice(0, 4)}*****${n.slice(-2)}`;

/**
 * WhatsApp Cloud API (Meta). Only two things are used:
 *  - sending a free-form text reply. Allowed without an approved template because every reply
 *    answers a message the user sent us (inside the 24-hour customer-service window).
 *  - verifying webhook calls: the subscription handshake and the X-Hub-Signature-256 HMAC.
 * Secrets live in the environment only; message text is never logged.
 */
@Injectable()
export class WhatsappClient {
  private readonly logger = new Logger('WhatsApp');
  private readonly phoneNumberId?: string;
  private readonly accessToken?: string;
  private readonly appSecret?: string;
  private readonly verifyToken?: string;
  private readonly graphVersion: string;
  /** International format without "+", or undefined when not configured. */
  readonly businessNumber?: string;

  constructor(config: ConfigService<Env, true>) {
    this.phoneNumberId = config.get('WHATSAPP_PHONE_NUMBER_ID', { infer: true });
    this.accessToken = config.get('WHATSAPP_ACCESS_TOKEN', { infer: true });
    this.appSecret = config.get('WHATSAPP_APP_SECRET', { infer: true });
    this.verifyToken = config.get('WHATSAPP_VERIFY_TOKEN', { infer: true });
    this.businessNumber = config.get('WHATSAPP_BUSINESS_NUMBER', { infer: true });
    this.graphVersion = config.get('WHATSAPP_GRAPH_VERSION', { infer: true });
  }

  /** Every value needed to receive and answer real messages is set. */
  get configured() {
    return !!(this.phoneNumberId && this.accessToken && this.appSecret && this.verifyToken && this.businessNumber);
  }

  /** The webhook belongs to our number (a WhatsApp Business account may hold several). */
  isOurNumber(phoneNumberId: unknown) {
    return typeof phoneNumberId === 'string' && phoneNumberId === this.phoneNumberId;
  }

  /** Meta's GET handshake: hub.verify_token must equal our secret (constant-time compare). */
  verifySubscription(mode: unknown, token: unknown): boolean {
    if (mode !== 'subscribe' || typeof token !== 'string' || !this.verifyToken) return false;
    return safeEqual(token, this.verifyToken);
  }

  /** X-Hub-Signature-256: "sha256=" + HMAC-SHA256(app secret, raw request body). */
  verifySignature(rawBody: Buffer | undefined, header: unknown): boolean {
    if (!this.appSecret || !rawBody || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
    const expected = createHmac('sha256', this.appSecret).update(rawBody).digest('hex');
    return safeEqual(header.slice(7).toLowerCase(), expected);
  }

  /** Free-form text reply. Errors are logged, never thrown (the webhook is already answered). */
  async sendText(to: string, body: string): Promise<boolean> {
    if (!this.phoneNumberId || !this.accessToken) {
      this.logger.error(`Cannot reply to ${maskNumber(to)}: WhatsApp is not configured`);
      return false;
    }
    try {
      const res = await fetch(`https://graph.facebook.com/${this.graphVersion}/${this.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: { preview_url: false, body },
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        // Meta's error object names the problem (code/type), never our message text.
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        this.logger.error(`Reply to ${maskNumber(to)} failed: HTTP ${res.status} ${detail}`);
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error(`Reply to ${maskNumber(to)} failed: ${error instanceof Error ? error.name : 'error'}`);
      return false;
    }
  }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
