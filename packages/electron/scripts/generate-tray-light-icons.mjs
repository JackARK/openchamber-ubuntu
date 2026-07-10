#!/usr/bin/env node
// Generate light (white-on-transparent) variants of every tray PNG so the
// tray icon stays visible in dark mode. On macOS the system tints template
// images automatically, so the originals work in both modes; on Linux
// (SNI/AppIndicator) no tinting happens — the source PNG color is what the
// user sees. Linux desktop in dark theme shows a dark icon on a dark panel,
// so we ship a parallel `-light.png` set that the runtime picks when
// `nativeTheme.shouldUseDarkColors` is true.
//
// Idempotent: overwrites existing light variants. Run after the source PNGs
// change (regenerated at design-time, not at build time — but cheap enough
// to re-run as part of the package script).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const electronRoot = path.resolve(__dirname, '..');
const trayDir = path.join(electronRoot, 'resources', 'icons', 'tray');
const statusDir = path.join(trayDir, 'status');

const SOURCES = [
  'trayTemplate-idle.png',
  'trayTemplate-idle@2x.png',
  'trayTemplate-unseen.png',
  'trayTemplate-unseen@2x.png',
  ...Array.from({ length: 16 }, (_, i) => `trayTemplate-breath-${String(i).padStart(2, '0')}.png`),
  ...Array.from({ length: 16 }, (_, i) => `trayTemplate-breath-${String(i).padStart(2, '0')}@2x.png`),
  'status/busy.png',
  'status/retry.png',
  'status/error.png',
  'status/unseen.png',
  'status/blank.png',
];

// Inverts RGB by mapping alpha-modulated luminance: a dark opaque pixel
// becomes bright opaque, a fully transparent pixel stays transparent.
// Channel-by-channel transform (alpha unchanged) keeps the silhouette.
const toLightBuffer = async (inputPath) => {
  const image = sharp(inputPath);
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += channels) {
    // alpha (index 3 for RGBA, or last channel) — preserve
    const a = data[i + channels - 1];
    if (a === 0) {
      // fully transparent → keep transparent
      for (let c = 0; c < channels; c++) out[i + c] = 0;
      continue;
    }
    // compute luminance of source pixel
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    // map dark → bright, keep alpha shape
    const inv = Math.round(255 * (1 - lum));
    out[i] = inv;
    out[i + 1] = inv;
    out[i + 2] = inv;
    out[i + channels - 1] = a;
  }
  return sharp(out, { raw: { width: info.width, height: info.height, channels } })
    .png()
    .toBuffer();
};

const transformName = (name) => {
  const ext = path.extname(name);
  const base = name.slice(0, -ext.length);
  return `${base}-light${ext}`;
};

const main = async () => {
  for (const rel of SOURCES) {
    const src = path.join(trayDir, rel);
    const out = path.join(trayDir, transformName(rel));
    try {
      await fs.access(src);
    } catch {
      // Missing source — skip silently. Status icons are optional in some
      // builds (e.g. macOS may not ship them), so we don't want to fail here.
      continue;
    }
    const buf = await toLightBuffer(src);
    await fs.writeFile(out, buf);
    process.stdout.write(`  wrote ${path.relative(trayDir, out)}\n`);
  }
};

main().catch((error) => {
  console.error('[tray-light] generation failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});