import { Controller, Get } from '@nestjs/common';
import { Public } from '../common/auth/decorators.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Controller('categories')
export class CategoriesController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  async list() {
    const [categories, counts] = await Promise.all([
      this.prisma.category.findMany({
        // Hidden categories are dashboard-only.
        where: { visible: true },
        orderBy: { sortOrder: 'asc' },
        select: { id: true, name: true, nameEn: true, shortName: true, listTitle: true, icon: true, onHome: true, comingSoon: true },
      }),
      // Only shops visible to the public are counted.
      this.prisma.shop.groupBy({ by: ['categoryId'], where: { status: 'APPROVED', pausedByOwner: false }, _count: { _all: true } }),
    ]);
    const byCategory = new Map(counts.map((c) => [c.categoryId, c._count._all]));
    return categories.map((c) => ({ ...c, shopsCount: byCategory.get(c.id) ?? 0 }));
  }
}
