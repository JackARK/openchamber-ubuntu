#!/usr/bin/env node
// Generate a multi-size PNG icon set for Linux packaging.
// electron-builder reads a directory of PNGs and installs them at
// /usr/share/icons/hicolor/SIZExSIZE/apps/{appName}.png during deb build.
//
// Output: packages/electron/resources/icons/icon-set/{SIZE}x{SIZE}.png
// Source: packages/electron/resources/icons/icon.png (1024x1024)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const electronRoot = path.resolve(__dirname, '..');
const iconsDir = path.join(electronRoot, 'resources', 'icons');
const sourceIcon = path.join(iconsDir, 'icon.png');
const outputDir = path.join(iconsDir, 'icon-set');

// hicolor theme sizes (freedesktop spec). 1024 is included so the
// large/preview sizes used by some launchers also resolve.
const SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512, 1024];

const main = async () => {
  await fs.access(sourceIcon);
  await fs.mkdir(outputDir, { recursive: true });

  const source = sharp(sourceIcon);
  const metadata = await source.metadata();
  if (metadata.width !== 1024 || metadata.height !== 1024) {
    throw new Error(`Expected 1024x1024 source, got ${metadata.width}x${metadata.height}`);
  }

  for (const size of SIZES) {
    const outPath = path.join(outputDir, `${size}x${size}.png`);
    await sharp(sourceIcon).resize(size, size, { fit: 'cover' }).png().toFile(outPath);
    process.stdout.write(`  wrote ${size}x${size}.png\n`);
  }
};

main().catch((error) => {
  console.error('[icons] generation failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});