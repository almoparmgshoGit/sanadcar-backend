import { Injectable, Logger } from '@nestjs/common';

const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
/** Expo limits: 100 messages per send request, 1000 ids per receipts request. */
export const SEND_CHUNK = 100;
export const RECEIPTS_CHUNK = 1000;
const TIMEOUT_MS = 10_000;

export type ExpoPushMessage = {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  sound: 'default';
  /** Android channel created by the app on startup. */
  channelId: 'default';
  priority: 'high';
  /** iOS app icon badge. */
  badge?: number;
  /** Seconds Expo/FCM/APNs keep retrying an offline phone. */
  ttl: number;
};

export type ExpoTicket = { status: 'ok'; id: string } | { status: 'error'; message?: string; details?: { error?: string } };
export type ExpoReceipt = { status: 'ok' } | { status: 'error'; message?: string; details?: { error?: string } };

/** Expo token format: ExponentPushToken[xxxx] (older: ExpoPushToken[xxxx]). */
export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;

/**
 * Thin client for the Expo Push API (which forwards to FCM / APNs). Optional access token
 * (EXPO_ACCESS_TOKEN) for Expo's "enhanced push security"; required once that is switched on.
 */
@Injectable()
export class ExpoPushClient {
  private readonly logger = new Logger(ExpoPushClient.name);
  private readonly accessToken = process.env.EXPO_ACCESS_TOKEN?.trim() || undefined;

  /** Tickets in the same order as `messages` (≤ SEND_CHUNK). Throws on a network/HTTP failure. */
  async send(messages: ExpoPushMessage[]): Promise<ExpoTicket[]> {
    const res = await this.post<{ data?: ExpoTicket[]; errors?: { code?: string; message?: string }[] }>(SEND_URL, messages);
    if (res.errors?.length) throw new Error(`Expo push rejected: ${res.errors.map((e) => e.code ?? e.message).join(', ')}`);
    return res.data ?? [];
  }

  async receipts(ids: string[]): Promise<Record<string, ExpoReceipt>> {
    const res = await this.post<{ data?: Record<string, ExpoReceipt> }>(RECEIPTS_URL, { ids });
    return res.data ?? {};
  }

  private async post<T>(url: string, body: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    };
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      // Never log the body we sent (it holds push tokens); the status is enough.
      this.logger.warn(`Expo push HTTP ${res.status} from ${url}`);
      throw new Error(`Expo push HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }
}
