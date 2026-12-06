export const API_PREFIX = 'api/v1';

/** VAT in basis points (15%). Integer math only. */
export const VAT_BASIS_POINTS = 1500;


/** Relative URL of a shop photo. Built from IDs only — never from the Host header. */
export const shopPhotoUrl = (shopId: string, photoId: string) => `/${API_PREFIX}/shops/${shopId}/photos/${photoId}`;
