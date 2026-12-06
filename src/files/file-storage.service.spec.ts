import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileStorageService } from './file-storage.service.js';

const solid = (w: number, h: number) => ({ create: { width: w, height: h, channels: 3 as const, background: '#3f50a0' } });

describe('FileStorageService.saveImage', () => {
  let dir: string;
  let files: FileStorageService;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sanad-files-'));
    files = new FileStorageService({ get: () => dir } as never);
    await files.onModuleInit();
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('accepts a still JPEG/PNG and re-encodes it to JPEG', async () => {
    const png = await sharp(solid(400, 300)).png().toBuffer();
    const stored = await files.saveImage(png);
    expect(stored.mimeType).toBe('image/jpeg');
    expect(stored.width).toBe(400);
  });

  it('rejects GIF', async () => {
    const gif = await sharp(solid(400, 400)).gif().toBuffer();
    await expect(files.saveImage(gif)).rejects.toThrow(/Only JPEG, PNG or WebP/);
  });

  it('rejects animated WebP', async () => {
    const frame = (bg: string) => sharp({ create: { width: 200, height: 200, channels: 3, background: bg } }).png().toBuffer();
    const animated = await sharp([await frame('#f00'), await frame('#00f')], { join: { animated: true } })
      .webp()
      .toBuffer();
    await expect(files.saveImage(animated)).rejects.toThrow(/Animated/);
  });

  it('rejects tiny images', async () => {
    const tiny = await sharp(solid(50, 50)).jpeg().toBuffer();
    await expect(files.saveImage(tiny)).rejects.toThrow(/at least/);
  });
});
