-- Map provider chosen from the dashboard: free OpenStreetMap (default), Google Maps or Mapbox, with their public keys.
ALTER TABLE "PlatformSettings" ADD COLUMN "mapsProvider" VARCHAR(10) NOT NULL DEFAULT 'osm';
ALTER TABLE "PlatformSettings" ADD COLUMN "googleMapsKey" VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "googleMapId" VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "mapboxToken" VARCHAR(300) NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "mapboxStyle" VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_mapsProvider_check" CHECK ("mapsProvider" IN ('osm', 'google', 'mapbox'));
