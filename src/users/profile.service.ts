import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { FileStorageService } from '../files/file-storage.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_VEHICLES, type CreateVehicleDto, type UpdateProfileDto, type UpdateVehicleDto } from './profile.schemas.js';

/** Explicit allow-list of profile fields read from the database (no excessive data exposure). */
const PROFILE_SELECT = {
  id: true,
  phone: true,
  name: true,
  email: true,
  accountType: true,
  role: true,
  region: true,
  governorate: true,
  notificationsEnabled: true,
  notifyPayments: true,
  notifyReviews: true,
  avatarFile: true,
  createdAt: true,
} as const;

const VEHICLE_SELECT = {
  id: true,
  make: true,
  model: true,
  year: true,
  plate: true,
  color: true,
  nickname: true,
  isDefault: true,
  createdAt: true,
} as const;

type ProfileRow = { avatarFile: string | null } & Record<string, unknown>;

/**
 * The stored file name never leaves the server. The client gets a private, authenticated URL whose
 * `v` changes with every new photo (cache busting), derived from the random file name.
 */
function toProfile<T extends ProfileRow>({ avatarFile, ...rest }: T) {
  return { ...rest, avatarUrl: avatarFile ? `/me/avatar?v=${avatarFile.slice(0, 8)}` : null };
}

@Injectable()
export class ProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStorageService,
  ) {}

  // ───────────── Profile ─────────────

  async get(userId: string) {
    return toProfile(await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: PROFILE_SELECT }));
  }

  async update(userId: string, dto: UpdateProfileDto) {
    return toProfile(await this.prisma.user.update({ where: { id: userId }, data: dto, select: PROFILE_SELECT }));
  }

  /** Account overview for the profile screen. Every count is scoped to the caller. */
  async summary(userId: string) {
    const [paid, unpaid, reviews, favorites, vehicles] = await Promise.all([
      this.prisma.invoice.aggregate({ where: { customerId: userId, status: { in: ['PAID', 'PAID_CASH'] } }, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.invoice.aggregate({ where: { customerId: userId, status: 'UNPAID' }, _count: { _all: true }, _sum: { total: true } }),
      this.prisma.review.count({ where: { userId } }),
      this.prisma.favorite.count({ where: { userId, shop: { status: 'APPROVED' } } }),
      this.prisma.vehicle.count({ where: { userId } }),
    ]);
    return {
      paidInvoices: paid._count._all,
      /** Halalas. */
      totalPaid: paid._sum.total ?? 0,
      unpaidInvoices: unpaid._count._all,
      /** Halalas. */
      totalDue: unpaid._sum.total ?? 0,
      reviews,
      favorites,
      vehicles,
    };
  }

  // ───────────── Avatar ─────────────

  /** Re-encodes and stores the new photo, then drops the previous file. */
  async setAvatar(userId: string, file: Buffer) {
    const stored = await this.files.saveImage(file);
    let previous: string | null;
    try {
      previous = await this.prisma.$transaction(async (tx) => {
        const before = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { avatarFile: true } });
        await tx.user.update({ where: { id: userId }, data: { avatarFile: stored.fileName } });
        return before.avatarFile;
      });
    } catch (error) {
      await this.files.delete(stored.fileName);
      throw error;
    }
    if (previous) await this.files.delete(previous);
    return this.get(userId);
  }

  async removeAvatar(userId: string) {
    const before = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { avatarFile: true } });
    if (!before.avatarFile) return;
    await this.prisma.user.update({ where: { id: userId }, data: { avatarFile: null } });
    await this.files.delete(before.avatarFile);
  }

  /** Path of the caller's own photo. There is no user id input: nobody can read another user's photo. */
  async avatarPath(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { avatarFile: true } });
    if (!user?.avatarFile) throw new NotFoundException();
    return this.files.pathFor(user.avatarFile);
  }

  // ───────────── Vehicles ─────────────

  listVehicles(userId: string) {
    return this.prisma.vehicle.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: VEHICLE_SELECT,
    });
  }

  async createVehicle(userId: string, dto: CreateVehicleDto) {
    return this.prisma.$transaction(async (tx) => {
      // Lock the owner row so parallel requests can't exceed the limit or create two defaults (no TOCTOU).
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      const count = await tx.vehicle.count({ where: { userId } });
      if (count >= MAX_VEHICLES) throw new BadRequestException(`You can save at most ${MAX_VEHICLES} cars`);

      const isDefault = count === 0 || dto.isDefault === true;
      if (isDefault) await tx.vehicle.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      return tx.vehicle.create({ data: { ...dto, userId, isDefault }, select: VEHICLE_SELECT });
    });
  }

  async updateVehicle(userId: string, vehicleId: string, dto: UpdateVehicleDto) {
    const { isDefault, ...fields } = dto;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      // Ownership is part of the lookup → 404 for anyone else's car (no IDOR / existence oracle).
      const vehicle = await tx.vehicle.findFirst({ where: { id: vehicleId, userId }, select: { id: true } });
      if (!vehicle) throw new NotFoundException();
      // A default can only be moved to another car, never just switched off.
      if (isDefault === true) {
        await tx.vehicle.updateMany({ where: { userId, isDefault: true, NOT: { id: vehicleId } }, data: { isDefault: false } });
      }
      return tx.vehicle.update({
        where: { id: vehicleId },
        data: { ...fields, ...(isDefault === true ? { isDefault: true } : {}) },
        select: VEHICLE_SELECT,
      });
    });
  }

  async deleteVehicle(userId: string, vehicleId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
      const vehicle = await tx.vehicle.findFirst({ where: { id: vehicleId, userId }, select: { id: true, isDefault: true } });
      if (!vehicle) throw new NotFoundException();
      await tx.vehicle.delete({ where: { id: vehicle.id } });
      if (vehicle.isDefault) {
        const next = await tx.vehicle.findFirst({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { id: true } });
        if (next) await tx.vehicle.update({ where: { id: next.id }, data: { isDefault: true } });
      }
    });
  }
}
