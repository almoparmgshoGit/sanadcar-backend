import { Body, Controller, Get, Injectable, Module, NotFoundException, Param, Put, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { AuditService } from '../admin/audit.service.js';
import { AdminAccess, CurrentStaff, type AuthStaff } from '../common/auth/admin.js';
import { Public } from '../common/auth/decorators.js';
import { clientMeta } from '../common/client-meta.js';
import { safeMultilineText, safeText } from '../common/validation.js';
import type { PolicyKind } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** URL slug ↔ database enum. Only these two pages exist; anything else is a 400. */
const kindSchema = z.enum(['terms', 'privacy']).transform((k) => k.toUpperCase() as PolicyKind);
const slugOf = (kind: PolicyKind) => kind.toLowerCase() as 'terms' | 'privacy';

/** Characters. Arabic is 2 bytes each in UTF-8, so a full page stays under the 100kb JSON body limit. */
export const POLICY_BODY_MAX = 40_000;

/**
 * Plain text only (safeMultilineText rejects "<", ">" and control characters), so the app and the
 * dashboard can never render markup from it. Formatting: "# " heading lines, "- " bullet lines.
 */
const savePolicySchema = z.strictObject({
  title: safeText(2, 120),
  body: safeMultilineText(POLICY_BODY_MAX).pipe(z.string().min(20, 'is too short')),
  published: z.boolean(),
});
type SavePolicyDto = z.infer<typeof savePolicySchema>;

const LABELS: Record<PolicyKind, string> = { TERMS: 'الشروط والأحكام', PRIVACY: 'سياسة الخصوصية' };

@Injectable()
export class PoliciesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Which pages the app can show (for the profile menu), without their bodies. */
  async publishedList() {
    const rows = await this.prisma.policyPage.findMany({
      where: { published: true },
      select: { kind: true, title: true, updatedAt: true },
      orderBy: { kind: 'asc' },
    });
    return rows.map((r) => ({ kind: slugOf(r.kind), title: r.title, updatedAt: r.updatedAt }));
  }

  async publishedPage(kind: PolicyKind) {
    const page = await this.prisma.policyPage.findFirst({
      where: { kind, published: true },
      select: { kind: true, title: true, body: true, updatedAt: true },
    });
    if (!page) throw new NotFoundException();
    return { ...page, kind: slugOf(page.kind) };
  }

  /** Both pages for the dashboard, drafts included (a missing row = never written). */
  async adminList() {
    const rows = await this.prisma.policyPage.findMany({
      select: { kind: true, title: true, body: true, published: true, updatedAt: true, updatedBy: { select: { name: true } } },
    });
    return (['TERMS', 'PRIVACY'] as const).map((kind) => {
      const row = rows.find((r) => r.kind === kind);
      return {
        kind: slugOf(kind),
        title: row?.title ?? LABELS[kind],
        body: row?.body ?? '',
        published: row?.published ?? false,
        updatedAt: row?.updatedAt ?? null,
        updatedBy: row?.updatedBy?.name ?? null,
      };
    });
  }

  async save(staff: AuthStaff, kind: PolicyKind, dto: SavePolicyDto, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.policyPage.findUnique({ where: { kind }, select: { published: true } });
      await tx.policyPage.upsert({
        where: { kind },
        create: { kind, ...dto, updatedById: staff.id },
        update: { ...dto, updatedById: staff.id },
      });
      const verb = dto.published && !before?.published ? 'نشر' : !dto.published && before?.published ? 'أخفى' : 'عدّل';
      await this.audit.log({ staffId: staff.id, action: 'policy.save', summary: `${verb} صفحة «${LABELS[kind]}»`, targetType: 'policy', targetId: slugOf(kind), ip }, tx);
    });
    return (await this.adminList()).find((p) => p.kind === slugOf(kind));
  }
}

@Controller('policies')
class PublicPoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  @Public()
  @Get()
  list() {
    return this.policies.publishedList();
  }

  @Public()
  @Get(':kind')
  page(@Param('kind', { schema: kindSchema }) kind: PolicyKind) {
    return this.policies.publishedPage(kind);
  }
}

/** Editing the legal pages is part of the platform settings ("settings" permission). Audited. */
@Controller('admin/policies')
class AdminPoliciesController {
  constructor(private readonly policies: PoliciesService) {}

  @AdminAccess('settings')
  @Get()
  list() {
    return this.policies.adminList();
  }

  @AdminAccess('settings')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Put(':kind')
  save(
    @CurrentStaff() s: AuthStaff,
    @Param('kind', { schema: kindSchema }) kind: PolicyKind,
    @Body({ schema: savePolicySchema }) dto: SavePolicyDto,
    @Req() req: Request,
  ) {
    return this.policies.save(s, kind, dto, clientMeta(req).ip);
  }
}

@Module({
  controllers: [PublicPoliciesController, AdminPoliciesController],
  providers: [PoliciesService, AuditService],
})
export class PoliciesModule {}
