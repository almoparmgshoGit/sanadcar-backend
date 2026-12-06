import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { isShopPermission, SHOP_PERMISSIONS, SHOP_ROLE_PRESETS, type ShopActor } from '../common/auth/shop.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { paginate } from '../common/validation.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ActivityQuery, InviteMemberDto, UpdateMemberDto } from './shop-team.schemas.js';

/** Upper bound per shop (invited + active + suspended): a small business, and no table flooding. */
const MAX_MEMBERS = 30;
const OPEN = ['INVITED', 'ACTIVE', 'SUSPENDED'] as const;

const MEMBER_SELECT = {
  id: true,
  name: true,
  phone: true,
  jobTitle: true,
  role: true,
  permissions: true,
  status: true,
  invitedAt: true,
  joinedAt: true,
  endedAt: true,
  user: { select: { name: true } },
} satisfies Prisma.ShopMemberSelect;

type MemberRow = Prisma.ShopMemberGetPayload<{ select: typeof MEMBER_SELECT }>;

/**
 * The account name is shown only after the employee accepted: before that, the owner must not learn
 * whether a phone number has a Sanad account (no account enumeration through invitations).
 */
function toMember({ user, permissions, ...m }: MemberRow) {
  const accepted = m.status === 'ACTIVE' || m.status === 'SUSPENDED' || (m.status === 'REMOVED' && m.joinedAt !== null);
  return { ...m, permissions: permissions.filter(isShopPermission), accountName: accepted ? (user?.name ?? null) : null };
}

@Injectable()
export class ShopTeamService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  // ───────────── Owner ─────────────

  /** The owner's approved shop. Employees are for running shops only. */
  private async ownShop(owner: ShopActor) {
    const shop = await this.prisma.shop.findUnique({
      where: { ownerId: owner.ownerId },
      select: { id: true, name: true, status: true, owner: { select: { phone: true } } },
    });
    if (!shop) throw new NotFoundException('You have not created a shop yet');
    if (shop.status !== 'APPROVED') throw new ConflictException('The shop must be approved before adding employees');
    return shop;
  }

  private async ownMember(owner: ShopActor, id: string) {
    const shop = await this.ownShop(owner);
    const member = await this.prisma.shopMember.findFirst({ where: { id, shopId: shop.id }, select: { ...MEMBER_SELECT, userId: true } });
    if (!member) throw new NotFoundException('Employee not found');
    return { shop, member };
  }

  async list(owner: ShopActor) {
    const shop = await this.ownShop(owner);
    const rows = await this.prisma.shopMember.findMany({
      where: { shopId: shop.id, status: { in: [...OPEN] } },
      orderBy: [{ status: 'asc' }, { invitedAt: 'desc' }],
      select: MEMBER_SELECT,
    });
    return { items: rows.map(toMember), permissions: SHOP_PERMISSIONS, presets: SHOP_ROLE_PRESETS, max: MAX_MEMBERS };
  }

  async get(owner: ShopActor, id: string) {
    const { member } = await this.ownMember(owner, id);
    const { userId: _userId, ...row } = member;
    return toMember(row);
  }

  async invite(owner: ShopActor, dto: InviteMemberDto) {
    const shop = await this.ownShop(owner);
    if (dto.phone === shop.owner.phone) throw new BadRequestException('You cannot add yourself as an employee');

    const open = await this.prisma.shopMember.count({ where: { shopId: shop.id, status: { in: [...OPEN] } } });
    if (open >= MAX_MEMBERS) throw new ConflictException('Employee limit reached');

    const data = {
      name: dto.name,
      jobTitle: dto.jobTitle,
      role: dto.role,
      permissions: dto.permissions,
      status: 'INVITED' as const,
      userId: null,
      invitedAt: new Date(),
      joinedAt: null,
      endedAt: null,
    };
    const existing = await this.prisma.shopMember.findUnique({
      where: { shopId_phone: { shopId: shop.id, phone: dto.phone } },
      select: { id: true, status: true },
    });
    let row: MemberRow;
    if (existing) {
      if (existing.status !== 'REMOVED') throw new ConflictException('This phone is already an employee or invited');
      row = await this.prisma.shopMember.update({ where: { id: existing.id }, data, select: MEMBER_SELECT });
    } else {
      try {
        row = await this.prisma.shopMember.create({ data: { ...data, shopId: shop.id, phone: dto.phone }, select: MEMBER_SELECT });
      } catch (error) {
        if (isUniqueViolation(error)) throw new ConflictException('This phone is already an employee or invited');
        throw error;
      }
    }

    const invitee = await this.prisma.user.findFirst({
      where: { phone: dto.phone, deletedAt: null, phoneVerifiedAt: { not: null } },
      select: { id: true },
    });
    if (invitee) {
      await this.notifications.create(invitee.id, {
        kind: 'STAFF',
        title: 'دعوة للانضمام لفريق محل',
        body: `${shop.name} يدعوك للانضمام كموظف. افتح الدعوة لقبولها أو رفضها.`,
        target: { shopJobId: row.id },
      });
    }
    return toMember(row);
  }

  async update(owner: ShopActor, id: string, dto: UpdateMemberDto) {
    const { shop, member } = await this.ownMember(owner, id);
    if (member.status === 'REMOVED') throw new ConflictException('This employee was removed');
    const row = await this.prisma.shopMember.update({
      where: { id },
      data: { name: dto.name, jobTitle: dto.jobTitle, role: dto.role, permissions: dto.permissions },
      select: MEMBER_SELECT,
    });
    if (member.userId && member.status === 'ACTIVE' && dto.permissions) {
      await this.notifications.create(member.userId, {
        kind: 'STAFF',
        title: 'تم تحديث صلاحياتك',
        body: `عدّل ${shop.name} صلاحياتك في المحل.`,
        target: { shopJobId: id },
      });
    }
    return toMember(row);
  }

  async setSuspended(owner: ShopActor, id: string, suspended: boolean) {
    const { shop, member } = await this.ownMember(owner, id);
    const from = suspended ? 'ACTIVE' : 'SUSPENDED';
    if (member.status !== from) throw new ConflictException(suspended ? 'Only active employees can be suspended' : 'This employee is not suspended');
    const row = await this.prisma.shopMember.update({ where: { id }, data: { status: suspended ? 'SUSPENDED' : 'ACTIVE' }, select: MEMBER_SELECT });
    if (suspended) await this.endShopSessions(id, 'suspended');
    if (member.userId) {
      await this.notifications.create(member.userId, {
        kind: 'STAFF',
        title: suspended ? 'تم إيقاف وصولك للمحل' : 'تمت إعادة تفعيل وصولك للمحل',
        body: suspended ? `أوقف ${shop.name} وصولك مؤقتاً.` : `يمكنك الآن العمل في ${shop.name} من جديد.`,
        target: { shopJobId: id },
      });
    }
    return toMember(row);
  }

  async remove(owner: ShopActor, id: string) {
    const { shop, member } = await this.ownMember(owner, id);
    if (member.status === 'REMOVED') return;
    await this.prisma.shopMember.update({ where: { id }, data: { status: 'REMOVED', endedAt: new Date() } });
    await this.endShopSessions(id, 'removed');
    if (member.userId && member.status !== 'INVITED') {
      await this.notifications.create(member.userId, {
        kind: 'STAFF',
        title: 'انتهى عملك في المحل',
        body: `أزالك ${shop.name} من فريق المحل.`,
        target: { shopJobId: id },
      });
    }
  }

  async activity(owner: ShopActor, q: ActivityQuery) {
    const shop = await this.ownShop(owner);
    const where = { shopId: shop.id, ...(q.memberId ? { memberId: q.memberId } : {}) };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.shopActivity.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...paginate(q.page, q.limit),
        select: { id: true, action: true, actorName: true, memberId: true, targetId: true, createdAt: true },
      }),
      this.prisma.shopActivity.count({ where }),
    ]);
    return { items, total };
  }

  // ───────────── Anyone acting for a shop ─────────────

  /** What the app needs to show shop mode: who you are there and what you may do. */
  async access(actor: ShopActor) {
    const [shop, member] = await Promise.all([
      actor.shopId ? this.prisma.shop.findUnique({ where: { id: actor.shopId }, select: { id: true, name: true } }) : null,
      actor.memberId
        ? this.prisma.shopMember.findUnique({ where: { id: actor.memberId }, select: { id: true, name: true, jobTitle: true, role: true } })
        : null,
    ]);
    return { isOwner: actor.memberId === null, permissions: actor.permissions, shop, member };
  }

  // ───────────── Employee (any signed-in account) ─────────────

  private async account(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, phone: true, shop: { select: { id: true } } } });
    if (!user) throw new NotFoundException();
    return user;
  }

  /** Pending invitations for this account's phone, and the current job (if any). */
  async myJob(userId: string) {
    const user = await this.account(userId);
    const shopSelect = { select: { id: true, name: true, address: true } };
    const [invitations, job] = await Promise.all([
      this.prisma.shopMember.findMany({
        where: { phone: user.phone, status: 'INVITED', shop: { status: 'APPROVED' } },
        orderBy: { invitedAt: 'desc' },
        select: { id: true, jobTitle: true, role: true, permissions: true, invitedAt: true, shop: shopSelect },
      }),
      this.prisma.shopMember.findFirst({
        where: { userId, status: { in: ['ACTIVE', 'SUSPENDED'] } },
        select: { id: true, name: true, jobTitle: true, role: true, permissions: true, status: true, joinedAt: true, shop: shopSelect },
      }),
    ]);
    const clean = <T extends { permissions: string[] }>(m: T) => ({ ...m, permissions: m.permissions.filter(isShopPermission) });
    return { invitations: invitations.map(clean), job: job ? clean(job) : null, ownsShop: user.shop !== null };
  }

  async accept(userId: string, id: string) {
    const user = await this.account(userId);
    if (user.shop) throw new ConflictException('Shop owners cannot join another shop as employees');
    const current = await this.prisma.shopMember.count({ where: { userId, status: { in: ['ACTIVE', 'SUSPENDED'] } } });
    if (current > 0) throw new ConflictException('Leave your current shop first');

    // The phone check binds the invitation to the verified phone of this account.
    let count: number;
    try {
      ({ count } = await this.prisma.shopMember.updateMany({
        where: { id, phone: user.phone, status: 'INVITED', shop: { status: 'APPROVED' } },
        data: { status: 'ACTIVE', userId, joinedAt: new Date() },
      }));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException('Leave your current shop first');
      throw error;
    }
    if (count !== 1) throw new NotFoundException('Invitation not found');
    await this.notifyOwner(id, 'انضم موظف جديد', `قبل ${user.name} دعوتك وأصبح من فريق المحل.`);
    return this.myJob(userId);
  }

  async decline(userId: string, id: string) {
    const user = await this.account(userId);
    const { count } = await this.prisma.shopMember.updateMany({
      where: { id, phone: user.phone, status: 'INVITED' },
      data: { status: 'REMOVED', endedAt: new Date() },
    });
    if (count !== 1) throw new NotFoundException('Invitation not found');
    await this.notifyOwner(id, 'رُفضت دعوة الانضمام', `اعتذر صاحب الرقم المدعو عن الانضمام لفريق المحل.`);
  }

  async leave(userId: string) {
    const user = await this.account(userId);
    const job = await this.prisma.shopMember.findFirst({ where: { userId, status: { in: ['ACTIVE', 'SUSPENDED'] } }, select: { id: true } });
    if (!job) throw new NotFoundException('You are not working in a shop');
    await this.prisma.shopMember.update({ where: { id: job.id }, data: { status: 'REMOVED', endedAt: new Date() } });
    await this.endShopSessions(job.id, 'left');
    await this.notifyOwner(job.id, 'غادر موظف المحل', `ترك ${user.name} العمل في المحل.`);
  }

  /** Ends the employee's shop mode on every device (the guard would refuse them anyway; this is explicit). */
  private async endShopSessions(memberId: string, reason: string) {
    await this.prisma.shopSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: reason } });
  }

  private async notifyOwner(memberId: string, title: string, body: string) {
    const member = await this.prisma.shopMember.findUnique({ where: { id: memberId }, select: { shop: { select: { ownerId: true } } } });
    if (!member) return;
    await this.notifications.notifyShop(member.shop.ownerId, 'owner', { kind: 'STAFF', title, body, target: { shopMemberId: memberId } });
  }
}
