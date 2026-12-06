import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { CampaignAudience, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FileStorageService } from '../files/file-storage.service.js';
import type { AuthStaff } from '../common/auth/admin.js';
import { AuditService } from '../admin/audit.service.js';
import { API_PREFIX } from '../common/constants.js';

const MAX_BANNERS = 20;
const SEND_CHUNK = 1000;

export type BannerInput = {
  title: string;
  subtitle: string;
  shopId: string | null;
  categoryId: string | null;
  active: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
};

const bannerImageUrl = (id: string, fileName: string) =>
  // The file name changes on every upload → safe to cache forever, and old URLs stop working.
  `/${API_PREFIX}/banners/${id}/image?v=${fileName.slice(0, 8)}`;

/** Recipients of a campaign: verified, active, non-deleted app accounts. */
function audienceWhere(audience: CampaignAudience): Prisma.UserWhereInput {
  const base: Prisma.UserWhereInput = { phoneVerifiedAt: { not: null }, status: 'ACTIVE', deletedAt: null };
  if (audience === 'CUSTOMERS') return { ...base, role: 'CUSTOMER' };
  if (audience === 'TRADERS') return { ...base, role: 'TRADER' };
  return { ...base, role: { in: ['CUSTOMER', 'TRADER'] } };
}

/** Home banners and dashboard announcement campaigns. */
@Injectable()
export class ContentService {
  private readonly logger = new Logger(ContentService.name);
  private sending = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStorageService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── Banners (public) ─────────────

  /** Active banners within their date window, with an image, pointing at public targets only. */
  async publicBanners() {
    const now = new Date();
    const rows = await this.prisma.banner.findMany({
      where: {
        active: true,
        imageFile: { not: null },
        AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
      },
      orderBy: { sortOrder: 'asc' },
      take: MAX_BANNERS,
      select: { id: true, title: true, subtitle: true, imageFile: true, categoryId: true, shop: { select: { id: true, status: true } } },
    });
    return rows.map((b) => ({
      id: b.id,
      title: b.title,
      subtitle: b.subtitle,
      imageUrl: bannerImageUrl(b.id, b.imageFile!),
      // A banner never links to a shop that isn't public any more.
      shopId: b.shop?.status === 'APPROVED' ? b.shop.id : null,
      categoryId: b.categoryId,
    }));
  }

  async bannerImagePath(id: string) {
    const banner = await this.prisma.banner.findUnique({ where: { id }, select: { imageFile: true } });
    if (!banner?.imageFile) throw new NotFoundException();
    return this.files.pathFor(banner.imageFile);
  }

  // ───────────── Banners (dashboard) ─────────────

  async adminBanners() {
    const rows = await this.prisma.banner.findMany({
      orderBy: { sortOrder: 'asc' },
      select: {
        id: true,
        title: true,
        subtitle: true,
        imageFile: true,
        shopId: true,
        categoryId: true,
        active: true,
        startsAt: true,
        endsAt: true,
        sortOrder: true,
        shop: { select: { name: true } },
      },
    });
    const now = Date.now();
    return rows.map(({ imageFile, shop, ...b }) => ({
      ...b,
      shopName: shop?.name ?? null,
      imageUrl: imageFile ? bannerImageUrl(b.id, imageFile) : null,
      startsAt: b.startsAt?.toISOString() ?? null,
      endsAt: b.endsAt?.toISOString() ?? null,
      /** What the app shows right now. */
      live: b.active && !!imageFile && (!b.startsAt || b.startsAt.getTime() <= now) && (!b.endsAt || b.endsAt.getTime() > now),
    }));
  }

  async createBanner(staff: AuthStaff, input: BannerInput, ip?: string) {
    await this.checkTargets(input);
    const count = await this.prisma.banner.count();
    if (count >= 50) throw new BadRequestException('Too many banners');
    const last = await this.prisma.banner.aggregate({ _max: { sortOrder: true } });
    const banner = await this.prisma.$transaction(async (tx) => {
      const created = await tx.banner.create({ data: { ...input, sortOrder: (last._max.sortOrder ?? 0) + 1 }, select: { id: true } });
      await this.audit.log({ staffId: staff.id, action: 'banner.create', summary: `أضاف البانر «${input.title}»`, targetType: 'banner', targetId: created.id, ip }, tx);
      return created;
    });
    return { id: banner.id };
  }

  async updateBanner(staff: AuthStaff, id: string, input: Partial<BannerInput>, ip?: string) {
    const current = await this.prisma.banner.findUnique({
      where: { id },
      select: { title: true, startsAt: true, endsAt: true, shopId: true, categoryId: true },
    });
    if (!current) throw new NotFoundException('Banner not found');
    // Validate against the resulting row, not just the patch (a stored shop + a new category = invalid).
    await this.checkTargets({
      shopId: input.shopId === undefined ? current.shopId : input.shopId,
      categoryId: input.categoryId === undefined ? current.categoryId : input.categoryId,
    });
    const startsAt = input.startsAt === undefined ? current.startsAt : input.startsAt;
    const endsAt = input.endsAt === undefined ? current.endsAt : input.endsAt;
    if (startsAt && endsAt && endsAt <= startsAt) throw new BadRequestException('endsAt must be after startsAt');
    await this.prisma.$transaction(async (tx) => {
      await tx.banner.update({ where: { id }, data: input });
      await this.audit.log({ staffId: staff.id, action: 'banner.update', summary: `عدّل البانر «${input.title ?? current.title}»`, targetType: 'banner', targetId: id, ip }, tx);
    });
  }

  /** Stores the re-encoded image, then swaps it in; the old file is removed afterwards. */
  async setBannerImage(staff: AuthStaff, id: string, file: Buffer, ip?: string) {
    const banner = await this.prisma.banner.findUnique({ where: { id }, select: { title: true, imageFile: true } });
    if (!banner) throw new NotFoundException('Banner not found');
    const stored = await this.files.saveImage(file);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.banner.update({ where: { id }, data: { imageFile: stored.fileName } });
        await this.audit.log({ staffId: staff.id, action: 'banner.image', summary: `غيّر صورة البانر «${banner.title}»`, targetType: 'banner', targetId: id, ip }, tx);
      });
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
    if (banner.imageFile) await this.files.delete(banner.imageFile);
    return { imageUrl: bannerImageUrl(id, stored.fileName) };
  }

  async reorderBanners(staff: AuthStaff, ids: string[], ip?: string) {
    const existing = await this.prisma.banner.findMany({ select: { id: true } });
    const known = new Set(existing.map((b) => b.id));
    if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
      throw new BadRequestException('ids must list every banner exactly once');
    }
    await this.prisma.$transaction([
      ...ids.map((id, i) => this.prisma.banner.update({ where: { id }, data: { sortOrder: i } })),
      this.prisma.auditLog.create({ data: { staffId: staff.id, action: 'banner.reorder', summary: 'أعاد ترتيب البنرات', ip: ip?.slice(0, 64) } }),
    ]);
  }

  async deleteBanner(staff: AuthStaff, id: string, ip?: string) {
    const banner = await this.prisma.banner.findUnique({ where: { id }, select: { title: true, imageFile: true } });
    if (!banner) throw new NotFoundException('Banner not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.banner.delete({ where: { id } });
      await this.audit.log({ staffId: staff.id, action: 'banner.delete', summary: `حذف البانر «${banner.title}»`, targetType: 'banner', targetId: id, ip }, tx);
    });
    if (banner.imageFile) await this.files.delete(banner.imageFile);
  }

  private async checkTargets(input: Partial<BannerInput>) {
    if (input.shopId && input.categoryId) throw new BadRequestException('Choose a shop or a category, not both');
    if (input.shopId && !(await this.prisma.shop.count({ where: { id: input.shopId, status: 'APPROVED' } }))) {
      throw new BadRequestException('shopId: unknown or not approved shop');
    }
    if (input.categoryId && !(await this.prisma.category.count({ where: { id: input.categoryId } }))) {
      throw new BadRequestException('categoryId: unknown category');
    }
  }

  // ───────────── Campaigns ─────────────

  async adminCampaigns() {
    const [rows, reach] = await Promise.all([
      this.prisma.campaign.findMany({
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: {
          id: true,
          title: true,
          body: true,
          audience: true,
          status: true,
          scheduledAt: true,
          sentAt: true,
          recipients: true,
          createdAt: true,
          createdBy: { select: { name: true } },
        },
      }),
      Promise.all((['ALL', 'CUSTOMERS', 'TRADERS'] as const).map((a) => this.prisma.user.count({ where: audienceWhere(a) }))),
    ]);
    return {
      /** Current audience sizes, for the compose form. */
      reach: { all: reach[0], customers: reach[1], traders: reach[2] },
      campaigns: rows.map(({ createdBy, ...c }) => ({
        ...c,
        audience: c.audience.toLowerCase(),
        status: c.status.toLowerCase(),
        scheduledAt: c.scheduledAt.toISOString(),
        sentAt: c.sentAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        by: createdBy?.name ?? '—',
      })),
    };
  }

  /** scheduledAt null → sent right away. Otherwise the scheduler sends it when due. */
  async createCampaign(
    staff: AuthStaff,
    input: { title: string; body: string; audience: CampaignAudience; scheduledAt: Date | null },
    ip?: string,
  ) {
    const now = new Date();
    if (input.scheduledAt && input.scheduledAt.getTime() < now.getTime() - 60_000) {
      throw new BadRequestException('scheduledAt must be in the future');
    }
    const campaign = await this.prisma.$transaction(async (tx) => {
      const created = await tx.campaign.create({
        data: { title: input.title, body: input.body, audience: input.audience, scheduledAt: input.scheduledAt ?? now, createdById: staff.id },
        select: { id: true },
      });
      await this.audit.log(
        {
          staffId: staff.id,
          action: input.scheduledAt ? 'campaign.schedule' : 'campaign.send',
          summary: `${input.scheduledAt ? 'جدول' : 'أرسل'} إشعار «${input.title}»`,
          targetType: 'campaign',
          targetId: created.id,
          ip,
        },
        tx,
      );
      return created;
    });
    if (!input.scheduledAt) await this.sendCampaign(campaign.id);
    return { id: campaign.id };
  }

  async cancelCampaign(staff: AuthStaff, id: string, ip?: string) {
    const cancelled = await this.prisma.campaign.updateManyAndReturn({
      where: { id, status: 'SCHEDULED' },
      data: { status: 'CANCELLED' },
      select: { title: true },
    });
    if (cancelled.length === 0) throw new ConflictException('Only scheduled campaigns can be cancelled');
    await this.audit.log({ staffId: staff.id, action: 'campaign.cancel', summary: `ألغى إشعار «${cancelled[0].title}» المجدول`, targetType: 'campaign', targetId: id, ip });
  }

  /** Sends due scheduled campaigns. Runs every minute; the claim makes it safe on many instances. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'campaigns' })
  async sendDueCampaigns() {
    if (this.sending) return;
    this.sending = true;
    try {
      const due = await this.prisma.campaign.findMany({
        where: { status: 'SCHEDULED', scheduledAt: { lte: new Date() } },
        orderBy: { scheduledAt: 'asc' },
        take: 5,
        select: { id: true },
      });
      for (const c of due) await this.sendCampaign(c.id);
    } catch (error) {
      this.logger.error('Sending campaigns failed', error instanceof Error ? error.stack : undefined);
    } finally {
      this.sending = false;
    }
  }

  /** Claims the campaign (SCHEDULED → SENDING) so exactly one sender delivers it, then fans out in chunks. */
  private async sendCampaign(id: string) {
    const claimed = await this.prisma.campaign.updateManyAndReturn({
      where: { id, status: 'SCHEDULED' },
      data: { status: 'SENDING' },
      select: { title: true, body: true, audience: true },
    });
    if (claimed.length === 0) return;
    const { title, body, audience } = claimed[0];

    let recipients = 0;
    let cursor: string | undefined;
    for (;;) {
      const users = await this.prisma.user.findMany({
        where: audienceWhere(audience),
        orderBy: { id: 'asc' },
        take: SEND_CHUNK,
        ...(cursor && { skip: 1, cursor: { id: cursor } }),
        select: { id: true },
      });
      if (users.length === 0) break;
      await this.prisma.notification.createMany({
        data: users.map((u) => ({ userId: u.id, kind: 'ANNOUNCEMENT' as const, title: title.slice(0, 120), body: body.slice(0, 300) })),
      });
      recipients += users.length;
      cursor = users[users.length - 1].id;
      if (users.length < SEND_CHUNK) break;
    }
    await this.prisma.campaign.update({ where: { id }, data: { status: 'SENT', sentAt: new Date(), recipients } });
  }
}
