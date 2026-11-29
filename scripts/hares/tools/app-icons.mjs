#!/usr/bin/env node
// Draws the app's icons from the v7 identity: the amber lantern dot, with its breathing halo, on the night
// background. The colours come from site/tokens.css, so the icons follow the theme. Run it after changing either:
//   node scripts/hares/tools/app-icons.mjs
// It writes public/icons/*.png and public/favicon.svg. The PNGs are drawn here, pixel by pixel, rather than
// rendered by a browser, so the same tokens always give the same bytes and no dependency is needed.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const tokensFile = fileURLToPath(new URL("../../../site/tokens.css", import.meta.url));
const publicDirectory = fileURLToPath(new URL("../web/public/", import.meta.url));

/** The dark theme's background and the amber, as [r, g, b]. */
export function identityColours(css = readFileSync(tokensFile, "utf8")) {
  const hex = (name) => {
    const value = css.match(new RegExp(`--hares-${name}:\\s*#([0-9a-f]{6})`, "i"))[1];
    return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16));
  };
  return { night: hex("bg"), amber: hex("amber") };
}

// Radii as a share of the icon's width. The dot and its two halo rings all sit inside a circle of 0.4, the
// safe zone a launcher keeps when it crops a maskable icon to any shape.
const DOT = 0.1875;
const HALO = 0.29;
const GLOW = 0.38;
const CORNER = 0.22;

/**
 * The files the app ships. "any" icons are a rounded square with clear corners; maskable and Apple icons fill the
 * square, because the launcher or iOS cuts their shape.
 */
export const ICONS = [
  { file: "icons/icon-192.png", size: 192, shape: "rounded" },
  { file: "icons/icon-512.png", size: 512, shape: "rounded" },
  { file: "icons/icon-maskable-192.png", size: 192, shape: "full" },
  { file: "icons/icon-maskable-512.png", size: 512, shape: "full" },
  { file: "icons/apple-touch-icon.png", size: 180, shape: "full" },
];

const SAMPLES = 4;

/** RGBA pixels of one icon, edges smoothed by sampling each pixel on a 4 by 4 grid. */
export function drawIcon(size, shape, { night, amber } = identityColours()) {
  const pixels = Buffer.alloc(size * size * 4);
  const inSquare = (x, y) => {
    if (shape === "full") return true;
    const r = CORNER;
    const dx = Math.max(r - x, 0, x - (1 - r));
    const dy = Math.max(r - y, 0, y - (1 - r));
    return dx * dx + dy * dy <= r * r;
  };
  const colourAt = (x, y) => {
    const d = Math.hypot(x - 0.5, y - 0.5);
    const share = d <= DOT ? 1 : d <= HALO ? 0.22 : d <= GLOW ? 0.1 : 0;
    return night.map((channel, i) => channel + (amber[i] - channel) * share);
  };
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let covered = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) / size;
          const y = (py + (sy + 0.5) / SAMPLES) / size;
          if (!inSquare(x, y)) continue;
          covered++;
          colourAt(x, y).forEach((value, i) => { sum[i] += value; });
        }
      }
      const at = (py * size + px) * 4;
      for (let i = 0; i < 3; i++) pixels[at + i] = covered ? Math.round(sum[i] / covered) : 0;
      pixels[at + 3] = Math.round((covered / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A PNG of RGBA pixels: 8 bits a channel, no filtering, maximum compression. */
export function encodePng(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The same drawing as an SVG for the browser tab, on a 32 unit square. */
export function faviconSvg({ night, amber } = identityColours()) {
  const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  const u = (share) => +(share * 32).toFixed(2);
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
    `  <rect width="32" height="32" rx="${u(CORNER)}" fill="${hex(night)}" />`,
    `  <circle cx="16" cy="16" r="${u(GLOW)}" fill="${hex(amber)}" fill-opacity="0.1" />`,
    `  <circle cx="16" cy="16" r="${u(HALO)}" fill="${hex(night)}" />`,
    `  <circle cx="16" cy="16" r="${u(HALO)}" fill="${hex(amber)}" fill-opacity="0.22" />`,
    `  <circle cx="16" cy="16" r="${u(DOT)}" fill="${hex(amber)}" />`,
    "</svg>",
    "",
  ].join("\n");
}

function main() {
  const colours = identityColours();
  for (const { file, size, shape } of ICONS) writeFileSync(publicDirectory + file, encodePng(size, drawIcon(size, shape, colours)));
  writeFileSync(publicDirectory + "favicon.svg", faviconSvg(colours));
  process.stdout.write(`Wrote ${ICONS.length} icons and favicon.svg.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
