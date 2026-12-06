import { NotificationsService } from './notifications.service.js';

const OWNER = '22222222-2222-4222-8222-222222222222';
const SHOP = '33333333-3333-4333-8333-333333333333';
const CASHIER = '77777777-7777-4777-8777-777777777777';

/** The DB returns the members matching the permission filter the service asked for. */
function setup(members: { userId: string; permissions: string[]; status: string }[], ownerPrefs = { notifyPayments: true, notifyReviews: true }) {
  const created: { userId: string; shopId: string }[][] = [];
  let memberWhere: { status: string; permissions: { has: string } } | undefined;
  const db = {
    shop: {
      findUnique: async (args: { select: { members: false | { where: { status: string; permissions: { has: string } } } } }) => {
        const sel = args.select.members;
        memberWhere = sel === false ? undefined : sel.where;
        return {
          id: SHOP,
          owner: ownerPrefs,
          members:
            sel === false
              ? undefined
              : members.filter((m) => m.status === sel.where.status && m.permissions.includes(sel.where.permissions.has)).map((m) => ({ userId: m.userId })),
        };
      },
    },
    notification: {
      createMany: async ({ data }: { data: { userId: string; shopId: string }[] }) => {
        created.push(data);
      },
    },
  };
  const service = new NotificationsService(db as never);
  return { service, db, created, memberWhere: () => memberWhere };
}

const data = { kind: 'INVOICE' as const, title: 't', body: 'b' };

describe('NotificationsService.notifyShop', () => {
  it('reaches the owner and only active employees holding the permission, tagged with the shop', async () => {
    const { service, db, created } = setup([
      { userId: CASHIER, permissions: ['invoices.view'], status: 'ACTIVE' },
      { userId: 'no-perm', permissions: ['reviews.view'], status: 'ACTIVE' },
      { userId: 'suspended', permissions: ['invoices.view'], status: 'SUSPENDED' },
    ]);
    await service.notifyShop(OWNER, 'invoices.view', data, db as never);
    expect(created[0].map((r) => r.userId).sort()).toEqual([CASHIER, OWNER].sort());
    expect(created[0].every((r) => r.shopId === SHOP)).toBe(true);
  });

  it('owner-only notices never reach employees', async () => {
    const { service, db, created, memberWhere } = setup([{ userId: CASHIER, permissions: ['finance.view'], status: 'ACTIVE' }]);
    await service.notifyShop(OWNER, 'owner', data, db as never);
    expect(memberWhere()).toBeUndefined();
    expect(created[0].map((r) => r.userId)).toEqual([OWNER]);
  });

  it("the owner's switch silences the owner only", async () => {
    const { service, db, created } = setup([{ userId: CASHIER, permissions: ['invoices.view'], status: 'ACTIVE' }], {
      notifyPayments: false,
      notifyReviews: true,
    });
    await service.notifyShop(OWNER, 'invoices.view', data, db as never, { preference: 'notifyPayments' });
    expect(created[0].map((r) => r.userId)).toEqual([CASHIER]);
  });
});
