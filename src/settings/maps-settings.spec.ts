import { describe, expect, it } from 'vitest';
import type { PlatformSettings } from '../generated/prisma/client.js';
import { DEFAULT_MAPBOX_STYLE, missingMapsFields, publicMaps } from './settings.service.js';

const base = { mapsProvider: 'osm', googleMapsKey: '', googleMapId: '', mapboxToken: '', mapboxStyle: '' } as PlatformSettings;

describe('map settings', () => {
  it('needs the key of the chosen provider', () => {
    expect(missingMapsFields({ ...base })).toEqual([]);
    expect(missingMapsFields({ ...base, mapsProvider: 'google' })).toEqual(['googleMapsKey']);
    expect(missingMapsFields({ ...base, mapsProvider: 'mapbox' })).toEqual(['mapboxToken']);
    expect(missingMapsFields({ ...base, mapsProvider: 'mapbox', mapboxToken: 'pk.x' })).toEqual([]);
  });

  it('sends only the chosen provider public keys', () => {
    const s = { ...base, googleMapsKey: 'AIzaKEY', mapboxToken: 'pk.TOKEN' };
    expect(publicMaps({ ...s, mapsProvider: 'osm' })).toEqual({ provider: 'osm' });
    expect(publicMaps({ ...s, mapsProvider: 'google' })).toEqual({ provider: 'google', google: { key: 'AIzaKEY', mapId: null } });
    expect(publicMaps({ ...s, mapsProvider: 'mapbox' })).toEqual({ provider: 'mapbox', mapbox: { token: 'pk.TOKEN', style: DEFAULT_MAPBOX_STYLE } });
  });

  it('falls back to the free map when the key is missing', () => {
    expect(publicMaps({ ...base, mapsProvider: 'google' })).toEqual({ provider: 'osm' });
  });
});
