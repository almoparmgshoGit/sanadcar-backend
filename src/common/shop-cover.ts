import { shopPhotoUrl } from './constants.js';

/**
 * The shop's first photo, used as its picture wherever the shop appears (invoices, bookings…).
 * Add `photos: SHOP_COVER_PHOTO` to a shop select, then map the row with `withShopCover`.
 */
export const SHOP_COVER_PHOTO = { orderBy: { sortOrder: 'asc' }, take: 1, select: { id: true } } as const;

/** Replaces `photos` with `photoUrl` (null when the shop has none). The URL is public only for approved shops. */
export function withShopCover<T extends { id: string; photos: { id: string }[] }>({ photos, ...shop }: T) {
  return { ...shop, photoUrl: photos[0] ? shopPhotoUrl(shop.id, photos[0].id) : null };
}
