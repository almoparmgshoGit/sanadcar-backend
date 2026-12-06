/**
 * Saudi regions → governorates. Mirrors src/constants/saudiRegions.ts in the mobile app.
 * Registration only accepts values from this list (allow-list validation).
 * NOTE: governorate lists are partial — replace with the full official list before launch.
 */
export const SAUDI_REGIONS: Record<string, readonly string[]> = {
  'الرياض': ['الرياض', 'الخرج', 'الدرعية', 'المجمعة', 'الدوادمي', 'وادي الدواسر', 'الزلفي', 'شقراء'],
  'مكة المكرمة': ['مكة المكرمة', 'جدة', 'الطائف', 'القنفذة', 'رابغ', 'الليث'],
  'المدينة المنورة': ['المدينة المنورة', 'ينبع', 'العلا', 'بدر', 'خيبر'],
  'القصيم': ['بريدة', 'عنيزة', 'الرس', 'البكيرية', 'المذنب'],
  'المنطقة الشرقية': ['الدمام', 'الخبر', 'الظهران', 'الأحساء', 'الجبيل', 'القطيف', 'حفر الباطن'],
  'عسير': ['أبها', 'خميس مشيط', 'بيشة', 'النماص', 'محايل عسير'],
  'تبوك': ['تبوك', 'الوجه', 'ضباء', 'أملج', 'تيماء'],
  'حائل': ['حائل', 'بقعاء', 'الشنان'],
  'الحدود الشمالية': ['عرعر', 'رفحاء', 'طريف'],
  'جازان': ['جازان', 'صبيا', 'أبو عريش', 'صامطة'],
  'نجران': ['نجران', 'شرورة', 'حبونا'],
  'الباحة': ['الباحة', 'بلجرشي', 'المندق'],
  'الجوف': ['سكاكا', 'دومة الجندل', 'القريات'],
};

export function isValidRegion(region: string, governorate: string) {
  return Object.hasOwn(SAUDI_REGIONS, region) && SAUDI_REGIONS[region].includes(governorate);
}
