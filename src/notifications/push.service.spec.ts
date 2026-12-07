import { PushService } from './push.service.js';
import type { ExpoPushMessage, ExpoTicket } from './expo-push.client.js';

const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '77777777-7777-4777-8777-777777777777';
const T1 = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const T2 = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

function setup(opts: { rows: { userId: string; shopId?: string | null; ageMs?: number }[]; devices: { userId: string; token: string }[]; tickets?: (m: ExpoPushMessage[]) => ExpoTicket[] }) {
  const sent: ExpoPushMessage[][] = [];
  const deleted: unknown[] = [];
  let deviceWhere: unknown;
  const prisma = {
    $queryRaw: vi.fn(async () =>
      opts.rows.map((r, i) => ({
        id: `n${i}`,
        userId: r.userId,
        shopId: r.shopId ?? null,
        kind: 'INVOICE',
        title: 'title',
        body: 'body',
        target: { invoiceId: 'x' },
        createdAt: new Date(Date.now() - (r.ageMs ?? 0)),
      })),
    ),
    pushDevice: {
      findMany: vi.fn(async (args: { where: unknown }) => {
        deviceWhere = args.where;
        return opts.devices;
      }),
      deleteMany: vi.fn(async (args: unknown) => {
        deleted.push(args);
        return { count: 1 };
      }),
    },
    notification: { groupBy: vi.fn(async () => [{ userId: USER, _count: { _all: 3 } }]) },
  };
  const expo = {
    send: vi.fn(async (m: ExpoPushMessage[]) => {
      sent.push(m);
      return opts.tickets ? opts.tickets(m) : m.map((_, i) => ({ status: 'ok' as const, id: `t${i}` }));
    }),
    receipts: vi.fn(),
  };
  return { service: new PushService(prisma as never, expo as never), sent, deleted, deviceWhere: () => deviceWhere };
}

describe('PushService.sendBatch', () => {
  it('pushes each notification to every phone of its recipient, with the badge and navigation data', async () => {
    const { service, sent } = setup({
      rows: [{ userId: USER, shopId: 'shop-1' }],
      devices: [
        { userId: USER, token: T1 },
        { userId: OTHER, token: T2 },
      ],
    });
    await service.sendBatch();
    expect(sent).toHaveLength(1);
    expect(sent[0].map((m) => m.to)).toEqual([T1]);
    expect(sent[0][0]).toMatchObject({ badge: 3, data: { notificationId: 'n0', kind: 'invoice', scope: 'shop', target: { invoiceId: 'x' } } });
  });

  it('only phones of valid sessions and of accounts that kept notifications on', async () => {
    const { service, deviceWhere } = setup({ rows: [{ userId: USER }], devices: [] });
    await service.sendBatch();
    expect(deviceWhere()).toMatchObject({
      session: { revokedAt: null },
      user: { notificationsEnabled: true, status: 'ACTIVE', deletedAt: null },
    });
  });

  it('does not push stale notifications', async () => {
    const { service, sent } = setup({ rows: [{ userId: USER, ageMs: 2 * 60 * 60 * 1000 }], devices: [{ userId: USER, token: T1 }] });
    await service.sendBatch();
    expect(sent).toHaveLength(0);
  });

  it('forgets phones Expo reports as unregistered', async () => {
    const { service, deleted } = setup({
      rows: [{ userId: USER }],
      devices: [{ userId: USER, token: T1 }],
      tickets: () => [{ status: 'error', details: { error: 'DeviceNotRegistered' } }],
    });
    await service.sendBatch();
    expect(deleted).toEqual([{ where: { token: { in: [T1] } } }]);
  });
});
