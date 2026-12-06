import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import type { Env } from '../config/env.js';

// Phone camera photos can exceed 5MB; anything accepted is re-encoded to a small JPEG anyway.
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const ALLOWED_INPUT_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_INPUT_PIXELS = 40_000_000; // decompression-bomb guard
const MAX_DIMENSION = 2048;
const MIN_DIMENSION = 100;
const STORED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;

export type StoredImage = { fileName: string; mimeType: 'image/jpeg'; size: number; width: number; height: number };

/**
 * Image uploads, defended in layers:
 *  - The client's file name, extension and Content-Type are ignored entirely.
 *  - The real type is sniffed from the magic bytes; only JPEG/PNG/WebP are accepted
 *    (no SVG/HTML/polyglots → no stored XSS, no MIME/extension bypass).
 *  - Every image is decoded and re-encoded to a fresh JPEG by sharp: embedded payloads and
 *    EXIF metadata (incl. GPS location) are dropped; pixel count is capped.
 *  - Stored under a server-generated UUID name inside UPLOAD_DIR, outside the code tree,
 *    with exclusive create (no overwrite) → no path traversal, no arbitrary file write.
 */
@Injectable()
export class FileStorageService implements OnModuleInit {
  private readonly logger = new Logger(FileStorageService.name);
  readonly root: string;

  constructor(config: ConfigService<Env, true>) {
    this.root = path.resolve(config.get('UPLOAD_DIR', { infer: true }));
  }

  async onModuleInit() {
    await mkdir(this.root, { recursive: true });
  }

  async saveImage(input: Buffer): Promise<StoredImage> {
    if (!input.length || input.length > MAX_UPLOAD_BYTES) throw new BadRequestException('Invalid image size');

    const detected = await fileTypeFromBuffer(input);
    if (!detected || !ALLOWED_INPUT_MIME.has(detected.mime)) {
      throw new BadRequestException('Only JPEG, PNG or WebP images are allowed');
    }

    // Still photos only: animated WebP is refused (GIF/APNG never get past the type check above),
    // and so are images too small to be a real photo.
    let meta: Metadata;
    try {
      meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).metadata();
    } catch {
      throw new BadRequestException('The image could not be processed');
    }
    if ((meta.pages ?? 1) > 1) throw new BadRequestException('Animated images are not allowed');
    if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < MIN_DIMENSION) {
      throw new BadRequestException(`The image must be at least ${MIN_DIMENSION}px on each side`);
    }

    let output: Buffer;
    let info: OutputInfo;
    try {
      ({ data: output, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false })
        .rotate()
        .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer({ resolveWithObject: true }));
    } catch {
      throw new BadRequestException('The image could not be processed');
    }

    const fileName = `${randomUUID()}.jpg`;
    await writeFile(this.pathFor(fileName), output, { flag: 'wx', mode: 0o640 });
    return { fileName, mimeType: 'image/jpeg', size: output.length, width: info.width, height: info.height };
  }

  async delete(fileName: string): Promise<void> {
    try {
      await unlink(this.pathFor(fileName));
    } catch (error) {
      this.logger.warn(`Could not delete stored file: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`);
    }
  }

  /** Absolute path of a stored file. Rejects anything that isn't a server-generated name. */
  pathFor(fileName: string): string {
    if (!STORED_NAME.test(fileName)) throw new BadRequestException('Invalid file');
    const full = path.resolve(this.root, fileName);
    if (path.dirname(full) !== this.root) throw new BadRequestException('Invalid file');
    return full;
  }
}
