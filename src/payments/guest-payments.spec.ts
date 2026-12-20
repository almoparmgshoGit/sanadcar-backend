import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { newPayToken, PAY_TOKEN_PATTERN } from '../common/random-codes.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { WalletService } from '../wallet/wallet.service.js';
import type { PaymentGateway } from './payment-gateway.js';
import { PaymentsService } from './payments.service.js';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';

const TOKEN = newPayToken();
const KEY = '7b0f4c56-3a51-4d0e-9a1e-2f7d3c9e8a10';

/** A minimal in-memory stand-in for the parts of Prisma the guest payment flow touches. */
function setup(opts: { invoiceStatus?: string; existingPayment?: { payToken: string } } = {}) {
  const invoice = { id: 'inv-1', total: 11_500, status: opts.invoiceStatus ?? 'UNPAID', payToken: TOKEN, paymentId: null as string | null };
  const payment = {
    id: 'pay-1',
    status: 'PENDING',
    method: 'MADA',
    amount: 11_500,
    transactionId: null as string | null,
    failureReason: null as string | null,
    walletAmount: 0,
    userId: null,
    createdAt: new Date(),
    completedAt: null as Date | null,
  };
  const prisma = {
    $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    invoice: {
      findUnique: vi.fn(async () => ({ id: invoice.id, total: invoice.total })),
      updateMany: vi.fn(async ({ where, data }: { where: { status?: string }; data: { status?: string } }) => {
        if (where.status && where.status !== invoice.status) return { count: 0 };
        if (data.status) invoice.status = data.status;
        return { count: 1 };
      }),
      update: vi.fn(async () => invoice),
      findMany: vi.fn(async () => [{ number: 'INV-1' }]),
    },
    payment: {
      findFirst: vi.fn(async () =>
        opts.existingPayment ? { ...payment, invoices: [{ id: invoice.id, payToken: opts.existingPayment.payToken }] } : null,
      ),
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: payment.id })),
      updateMany: vi.fn(async ({ data }: { data: { status: string; transactionId?: string; failureReason?: string } }) => {
        Object.assign(payment, data);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        ...payment,
        user: null,
        invoices: [{ id: invoice.id, number: 'INV-1', total: invoice.total, guestName: 'أحمد', shop: { id: 's1', name: 'محل', ownerId: 'o1' } }],
      })),
    },
  };
  const notifications = { create: vi.fn(), notifyShop: vi.fn() };
  const settings = { isMethodEnabled: vi.fn(async () => true) };
  const gateway = {
    provider: 'mock',
    ensureReady: vi.fn(async () => undefined),
    start: vi.fn(async () => ({ kind: 'done' as const, result: { ok: true as const, transactionId: 'TX-1' } })),
  };
  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    gateway as unknown as PaymentGateway,
    notifications as unknown as NotificationsService,
    settings as unknown as SettingsService,
    { apply: vi.fn() } as unknown as WalletService,
    { get: () => 'https://sanadcar.example' } as unknown as ConfigService<Env, true>,
  );
  return { service, prisma, notifications, gateway, invoice };
}

describe('payment link tokens', () => {
  it('are 32 random bytes in base64url, never repeated', () => {
    const tokens = Array.from({ length: 200 }, newPayToken);
    for (const t of tokens) expect(t).toMatch(PAY_TOKEN_PATTERN);
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});

describe('guest payment (payment link)', () => {
  it('charges the amount from the DB, with no user and no wallet', async () => {
    const { service, prisma, gateway, invoice } = setup();
    const result = await service.payGuest(TOKEN, KEY, 'MADA');
    expect(prisma.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: null, amount: 11_500, walletAmount: 0 }) }),
    );
    expect(gateway.start).toHaveBeenCalledWith(expect.objectContaining({ amount: 11_500, method: 'MADA' }));
    expect(result.status).toBe('succeeded');
    expect(invoice.status).toBe('PAID');
  });

  it('notifies only the shop (a guest has no account)', async () => {
    const { service, notifications } = setup();
    await service.payGuest(TOKEN, KEY, 'MADA');
    expect(notifications.create).not.toHaveBeenCalled();
    expect(notifications.notifyShop).toHaveBeenCalledWith(
      'o1',
      'invoices.view',
      expect.objectContaining({ body: expect.stringContaining('أحمد') }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('refuses an invoice that is not unpaid (no double payment)', async () => {
    const { service, gateway } = setup({ invoiceStatus: 'PAID' });
    await expect(service.payGuest(TOKEN, KEY, 'MADA')).rejects.toBeInstanceOf(ConflictException);
    expect(gateway.start).not.toHaveBeenCalled();
  });

  it('replays the same key for the same link without charging again', async () => {
    const { service, gateway } = setup({ existingPayment: { payToken: TOKEN } });
    await service.payGuest(TOKEN, KEY, 'MADA');
    expect(gateway.start).not.toHaveBeenCalled();
  });

  it('refuses a key already used for another link', async () => {
    const { service, gateway } = setup({ existingPayment: { payToken: newPayToken() } });
    await expect(service.payGuest(TOKEN, KEY, 'MADA')).rejects.toBeInstanceOf(ConflictException);
    expect(gateway.start).not.toHaveBeenCalled();
  });
});

describe('guest payment through Telr (hosted page)', () => {
  function telrSetup(status: { kind: 'final'; result: { ok: true; transactionId: string } } | { kind: 'pending' }) {
    const s = setup();
    const checkout = { kind: 'redirect' as const, url: 'https://secure.telr.com/gateway/process.html?o=R1' };
    const stored: Record<string, unknown> = {};
    Object.assign(s.gateway, {
      provider: 'telr',
      start: vi.fn(async () => ({ kind: 'checkout' as const, provider: 'telr' as const, ref: 'R1', test: true, checkout })),
      status: vi.fn(async () => status),
    });
    const prisma = s.prisma as unknown as Record<string, Record<string, unknown>>;
    const baseUpdateMany = s.prisma.payment.updateMany;
    prisma.payment.updateMany = vi.fn(async (args: { data: Record<string, unknown> }) => {
      if ('providerRef' in args.data) {
        Object.assign(stored, args.data);
        return { count: 1 };
      }
      return baseUpdateMany(args as never);
    });
    const baseFind = s.prisma.payment.findUniqueOrThrow;
    prisma.payment.findUniqueOrThrow = vi.fn(async () => ({ ...(await baseFind()), ...stored }));
    // Only verifyGuest's lookup (ordered) finds the payment; the stale-payment sweep finds nothing.
    prisma.payment.findMany = vi.fn(async (args: { orderBy?: unknown }) => (args.orderBy ? [{ id: 'pay-1' }] : []));
    prisma.payment.findUnique = vi.fn(async () => ({
      id: 'pay-1', status: (await baseFind()).status, provider: 'telr', providerRef: 'R1', providerTest: true,
      checkout, amount: 11_500, walletAmount: 0, createdAt: new Date(),
    }));
    return { ...s, checkout };
  }

  it('returns the hosted page while pending and keeps the invoice reserved', async () => {
    const { service, invoice, checkout } = telrSetup({ kind: 'pending' });
    const result = await service.payGuest(TOKEN, KEY, 'MADA');
    expect(result).toMatchObject({ status: 'pending', checkout });
    expect(invoice.status).toBe('PROCESSING');
  });

  it('marks the invoice paid only from Telr’s answer', async () => {
    const { service, invoice } = telrSetup({ kind: 'final', result: { ok: true, transactionId: 'T-1' } });
    await service.payGuest(TOKEN, KEY, 'MADA');
    const verified = await service.verifyGuest(TOKEN);
    expect(verified.status).toBe('succeeded');
    expect(invoice.status).toBe('PAID');
  });

  it('releases the invoice when the guest gives up and Telr still has the order open', async () => {
    const { service, invoice } = telrSetup({ kind: 'pending' });
    await service.payGuest(TOKEN, KEY, 'MADA');
    await service.verifyGuest(TOKEN); // without abandon: stays pending
    expect(invoice.status).toBe('PROCESSING');
    const verified = await service.verifyGuest(TOKEN, true);
    expect(verified.status).toBe('failed');
    expect(invoice.status).toBe('UNPAID');
  });
});
