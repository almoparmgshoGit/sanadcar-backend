import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import argon2 from 'argon2';
import { PrismaClient } from '../src/generated/prisma/client.js';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

/** Same ids as src/data/categories.ts in the mobile app. */
const CATEGORIES = [
  { id: 'maintenance', name: 'ورش الصيانة', nameEn: 'Maintenance Workshops', icon: 'wrench', onHome: true, shortName: 'ورش', listTitle: 'ورش الصيانة' },
  { id: 'polish', name: 'التلميع والحماية', nameEn: 'Polish & Protection', icon: 'sparkles', onHome: true, shortName: 'تلميع', listTitle: 'مراكز التلميع والحماية' },
  { id: 'wash', name: 'غسيل السيارات', nameEn: 'Car Wash', icon: 'droplets', onHome: true, shortName: 'غسيل', listTitle: 'مغاسل السيارات' },
  { id: 'tires', name: 'الكفرات والجنوط', nameEn: 'Tires & Rims', icon: 'disc', onHome: true, shortName: 'كفرات', listTitle: 'محلات الكفرات والجنوط' },
  { id: 'oil', name: 'تغيير الزيوت', nameEn: 'Oil Change', icon: 'fuel', onHome: false, shortName: 'زيوت', listTitle: 'مراكز تغيير الزيوت' },
  { id: 'tint', name: 'التظليل والعزل', nameEn: 'Tint & Insulation', icon: 'sun', onHome: false, shortName: 'تظليل', listTitle: 'محلات التظليل والعزل' },
  { id: 'batteries', name: 'البطاريات', nameEn: 'Batteries', icon: 'battery', onHome: false, shortName: 'بطاريات', listTitle: 'محلات البطاريات' },
  { id: 'accessories', name: 'الزينة والإكسسوارات', nameEn: 'Accessories', icon: 'gem', onHome: false, shortName: 'زينة', listTitle: 'محلات الزينة والإكسسوارات' },
  { id: 'towing', name: 'السطحات', nameEn: 'Tow Trucks', icon: 'truck', onHome: false, shortName: 'سطحات', listTitle: 'السطحات' },
  { id: 'parts', name: 'قطع الغيار', nameEn: 'Spare Parts', icon: 'wrench', onHome: false, shortName: 'قطع غيار', listTitle: 'قطع الغيار', comingSoon: true },
];

async function main() {
  for (const [i, c] of CATEGORIES.entries()) {
    const data = { ...c, sortOrder: i, comingSoon: c.comingSoon ?? false };
    await prisma.category.upsert({ where: { id: c.id }, create: data, update: data });
  }
  console.log(`Seeded ${CATEGORIES.length} categories`);

  // Dashboard roles (permissions = dashboard sections). The super role is locked and has everything.
  for (const role of STAFF_ROLES) {
    await prisma.staffRole.upsert({ where: { id: role.id }, create: role, update: { name: role.name, locked: role.locked } });
  }
  console.log(`Seeded ${STAFF_ROLES.length} staff roles`);

  // The first super admin can only be created here (never through the API).
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (email && password) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email');
    if (password.length < 12 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      throw new Error('ADMIN_PASSWORD must be at least 12 characters with letters and digits');
    }
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    const name = process.env.ADMIN_NAME?.trim() || 'مدير النظام';
    await prisma.staff.upsert({
      where: { email },
      create: { email, name, passwordHash, roleId: 'super' },
      update: { passwordHash, roleId: 'super', status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null },
    });
    console.log(`Super admin ${email} created/updated`);
  }
}

const STAFF_ROLES = [
  { id: 'super', name: 'مدير النظام', locked: true, permissions: [] as string[] },
  { id: 'ops', name: 'العمليات', locked: false, permissions: ['overview', 'shops', 'customers', 'categories', 'reviews', 'notifications', 'banners'] },
  { id: 'finance', name: 'المالية', locked: false, permissions: ['overview', 'invoices', 'payouts'] },
  { id: 'support', name: 'الدعم الفني', locked: false, permissions: ['overview', 'customers', 'reviews', 'notifications'] },
];

try {
  await main();
} finally {
  await prisma.$disconnect();
}
