import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service.js';
import { ExpoPushClient, RECEIPTS_CHUNK, SEND_CHUNK, type ExpoPushMessage } from './expo-push.client.js';

/** Rows claimed per tick (the outbox is polled every POLL_MS). */
const BATCH = 500;
const POLL_MS = 3_000;
/** A notification older than this when the sender sees it (server was down…) is not pushed any more. */
const STALE_MS = 60 * 60 * 1000;
/** Offline phones: Expo/FCM/APNs keep a push this long. */
const TTL_SECONDS = 24 * 60 * 60;
/** Expo receipts are ready after ~15 min and kept 24 h. */
const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const MAX_PENDING_RECEIPTS = 50_000;

type Claimed = {
  id: string;
  userId: string;
  shopId: string | null;
  kind: string;
  title: string;
  body: string;
  target: unknown;
  createdAt: Date;
};

/**
 * Push notifications on top of the in-app notifications (the Notification table is the outbox):
 * every row any service creates is pushed once to the recipient's phones, after its transaction
 * commits (an uncommitted or rolled-back row is never seen). Rows are CLAIMED with
 * `FOR UPDATE SKIP LOCKED` → safe with several API instances, never sent twice.
 *
 * Who receives: phones registered on a session that is still valid (not revoked, not expired),
 * of an active, non-deleted account with notifications switched on. Logging out therefore stops
 * pushes to that phone without any extra step.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private sending = false;
  /** Ticket id → token, for the receipt check (in memory: best effort, lost on restart). */
  private readonly pendingReceipts = new Map<string, { token: string; at: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly expo: ExpoPushClient,
  ) {}

  // ───────────── Devices ─────────────

  /**
   * Binds the phone's token to the caller's current session. One phone per session (a newer token
   * replaces the old one), and one owner per token (another account signing in on the same phone
   * takes the token over).
   */
  async register(userId: string, sessionId: string, token: string, platform: 'ios' | 'android') {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.pushDevice.deleteMany({ where: { sessionId, token: { not: token } } }),
      this.prisma.pushDevice.upsert({
        where: { token },
        create: { userId, sessionId, token, platform, lastSeenAt: now },
        update: { userId, sessionId, platform, lastSeenAt: now },
      }),
    ]);
  }

  /** This session's phone stops receiving pushes (notifications switched off, before logout). */
  async unregister(sessionId: string) {
    await this.prisma.pushDevice.deleteMany({ where: { sessionId } });
  }

  // ───────────── Sender ─────────────

  @Interval('push-sender', POLL_MS)
  async tick() {
    if (this.sending) return;
    this.sending = true;
    try {
      // Drain a burst (e.g. a campaign) without waiting for the next tick, but yield after a while.
      for (let i = 0; i < 20; i++) {
        if ((await this.sendBatch()) < BATCH) break;
      }
    } catch (error) {
      this.logger.error('Push sender failed', error instanceof Error ? error.stack : undefined);
    } finally {
      this.sending = false;
    }
  }

  /** Claims up to BATCH unsent notifications and pushes them. Returns how many were claimed. */
  async sendBatch(): Promise<number> {
    const rows = await this.prisma.$queryRaw<Claimed[]>`
      UPDATE "Notification" SET "pushedAt" = now()
      WHERE "id" IN (
        SELECT "id" FROM "Notification"
        WHERE "pushedAt" IS NULL
        ORDER BY "createdAt"
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "userId", "shopId", "kind"::text AS "kind", "title", "body", "target", "createdAt"`;
    if (rows.length === 0) return 0;

    const fresh = rows.filter((r) => Date.now() - r.createdAt.getTime() < STALE_MS);
    const userIds = [...new Set(fresh.map((r) => r.userId))];
    if (userIds.length === 0) return rows.length;

    const now = new Date();
    const [devices, unread] = await Promise.all([
      this.prisma.pushDevice.findMany({
        where: {
          userId: { in: userIds },
          session: { revokedAt: null, expiresAt: { gt: now } },
          user: { notificationsEnabled: true, status: 'ACTIVE', deletedAt: null },
        },
        select: { userId: true, token: true },
      }),
      // iOS icon badge = everything unread (personal + shop).
      this.prisma.notification.groupBy({ by: ['userId'], where: { userId: { in: userIds }, readAt: null }, _count: { _all: true } }),
    ]);
    if (devices.length === 0) return rows.length;

    const tokensByUser = new Map<string, string[]>();
    for (const d of devices) tokensByUser.set(d.userId, [...(tokensByUser.get(d.userId) ?? []), d.token]);
    const badgeByUser = new Map(unread.map((u) => [u.userId, u._count._all]));

    const messages: ExpoPushMessage[] = [];
    for (const n of fresh) {
      for (const to of tokensByUser.get(n.userId) ?? []) {
        messages.push({
          to,
          title: n.title,
          body: n.body,
          // Only ids/kinds: the app opens the screen and loads the details with its own token.
          data: {
            notificationId: n.id,
            kind: n.kind.toLowerCase(),
            scope: n.shopId ? 'shop' : 'personal',
            target: n.target ?? null,
          },
          sound: 'default',
          channelId: 'default',
          priority: 'high',
          badge: badgeByUser.get(n.userId) ?? 0,
          ttl: TTL_SECONDS,
        });
      }
    }

    let sent = 0;
    for (let i = 0; i < messages.length; i += SEND_CHUNK) {
      sent += await this.sendChunk(messages.slice(i, i + SEND_CHUNK));
    }
    if (sent) this.logger.log(`Push: ${sent}/${messages.length} sent for ${fresh.length} notification(s)`);
    return rows.length;
  }

  private async sendChunk(chunk: ExpoPushMessage[]): Promise<number> {
    let tickets;
    try {
      tickets = await this.expo.send(chunk);
    } catch {
      // One retry for a transient failure; after that the push is dropped (the in-app notification stays).
      await new Promise((r) => setTimeout(r, 1_000));
      try {
        tickets = await this.expo.send(chunk);
      } catch (error) {
        this.logger.warn(`Push chunk dropped (${chunk.length}): ${error instanceof Error ? error.message : 'error'}`);
        return 0;
      }
    }
    const dead: string[] = [];
    let ok = 0;
    tickets.forEach((t, i) => {
      const token = chunk[i]?.to;
      if (!token) return;
      if (t.status === 'ok') {
        ok++;
        if (this.pendingReceipts.size < MAX_PENDING_RECEIPTS) this.pendingReceipts.set(t.id, { token, at: Date.now() });
      } else if (t.details?.error === 'DeviceNotRegistered') {
        dead.push(token);
      } else {
        this.logger.warn(`Push ticket error: ${t.details?.error ?? t.message ?? 'unknown'}`);
      }
    });
    await this.forget(dead);
    return ok;
  }

  /** Uninstalled apps / revoked tokens show up in the receipts: those phones are removed. */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'push-receipts' })
  async checkReceipts() {
    const due = [...this.pendingReceipts].filter(([, v]) => Date.now() - v.at >= RECEIPT_DELAY_MS);
    for (let i = 0; i < due.length; i += RECEIPTS_CHUNK) {
      const chunk = due.slice(i, i + RECEIPTS_CHUNK);
      try {
        const receipts = await this.expo.receipts(chunk.map(([id]) => id));
        const dead: string[] = [];
        for (const [id, { token }] of chunk) {
          const r = receipts[id];
          if (r?.status === 'error') {
            if (r.details?.error === 'DeviceNotRegistered') dead.push(token);
            else this.logger.warn(`Push receipt error: ${r.details?.error ?? r.message ?? 'unknown'}`);
          }
        }
        await this.forget(dead);
      } catch (error) {
        this.logger.warn(`Push receipts check failed: ${error instanceof Error ? error.message : 'error'}`);
      }
      for (const [id] of chunk) this.pendingReceipts.delete(id);
    }
  }

  /** Phones on sessions that ended (logout, revoked, expired) are deleted once a day. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'push-devices-cleanup', timeZone: 'Asia/Riyadh' })
  async cleanup() {
    try {
      const { count } = await this.prisma.pushDevice.deleteMany({
        where: { session: { OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: new Date() } }] } },
      });
      if (count) this.logger.log(`Push: removed ${count} device(s) of ended sessions`);
    } catch (error) {
      this.logger.error('Push devices cleanup failed', error instanceof Error ? error.stack : undefined);
    }
  }

  private async forget(tokens: string[]) {
    if (tokens.length) await this.prisma.pushDevice.deleteMany({ where: { token: { in: tokens } } });
  }
}
