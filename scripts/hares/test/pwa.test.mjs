// The installable-app files: the manifest agrees with the design tokens, its icons
// exist at the sizes it claims, and the page links them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ICONS, drawIcon, encodePng, faviconSvg, identityColours } from "../tools/app-icons.mjs";

const web = (file) => fileURLToPath(new URL(`../web/${file}`, import.meta.url));
const manifest = JSON.parse(readFileSync(web("public/manifest.webmanifest"), "utf8"));
const tokens = readFileSync(fileURLToPath(new URL("../../../site/tokens.css", import.meta.url)), "utf8");

function pngSize(file) {
  const bytes = readFileSync(web(`public${file}`));
  assert.equal(bytes.subarray(1, 4).toString(), "PNG", file);
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

// Break caught: the home screen shows the wrong name, or the manifest id changes. Installs made before the manifest had
// an id were given "/" (its start_url), so any other id makes Android treat it as a new app that never updates the old one.
test("the manifest names the app ħares, keeps the id installed apps already have, starts at Now and uses the dark background from the tokens", () => {
  const bg = tokens.match(/--hares-bg:\s*(#[0-9a-f]+)/i)[1].toLowerCase();
  assert.equal(manifest.name, "ħares");
  assert.equal(manifest.short_name, "ħares");
  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.background_color, bg);
  assert.equal(manifest.theme_color, bg);
});

test("it has 192 and 512 icons, plain and maskable, that are the size they claim", () => {
  const found = manifest.icons.map((icon) => `${icon.sizes}${icon.purpose === "maskable" ? " maskable" : ""}`);
  assert.deepEqual(found.sort(), ["192x192", "192x192 maskable", "512x512", "512x512 maskable"]);
  for (const icon of manifest.icons) assert.equal(pngSize(icon.src), icon.sizes, icon.src);
  assert.equal(pngSize("/icons/apple-touch-icon.png"), "180x180");
});

// Break caught: an icon left as the old artwork, or not redrawn after the theme's night or amber changed.
test("every icon and the favicon are the lantern drawn from the current tokens", () => {
  for (const { file, size, shape } of ICONS) assert.ok(readFileSync(web(`public/${file}`)).equals(encodePng(size, drawIcon(size, shape))), `${file} is stale: run node scripts/hares/tools/app-icons.mjs`);
  assert.equal(readFileSync(web("public/favicon.svg"), "utf8"), faviconSvg());
});

// Break caught: the lantern drawn off centre or in the wrong colours, a maskable icon whose halo reaches past the
// safe zone a launcher crops to, or an "any" icon with square corners.
test("the icon is an amber dot on night, inside the maskable safe zone, and the plain icon has clear corners", () => {
  const size = 100;
  const pixel = (pixels, x, y) => [...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
  const { night, amber } = identityColours();
  const masked = drawIcon(size, "full");
  assert.deepEqual(pixel(masked, 50, 50), [...amber, 255], "amber in the middle");
  for (const [x, y] of [[50, 9], [91, 50], [21, 21], [0, 0]]) assert.deepEqual(pixel(masked, x, y), [...night, 255], `plain night at ${x},${y}, outside the 40% safe circle`);
  const plain = drawIcon(size, "rounded");
  assert.equal(pixel(plain, 0, 0)[3], 0, "a clear corner");
  assert.deepEqual(pixel(plain, 50, 1), [...night, 255], "night along the edge");
});

test("the page links the manifest, the Home Screen icon and the theme script, and the worker has no fetch handler", () => {
  const html = readFileSync(web("src/index.html"), "utf8");
  assert.match(html, /<script src="\/theme-init\.js"><\/script>/);
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png"/);
  assert.doesNotMatch(readFileSync(web("public/sw.js"), "utf8"), /addEventListener\(\s*['"]fetch['"]/);
});

test("the fonts the stylesheet names are self-hosted with their licence, and nothing loads from a font service", () => {
  const css = readFileSync(web("src/styles.css"), "utf8");
  for (const file of css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)) assert.ok(readFileSync(web(`public/fonts/${file[1]}`)).length > 10_000, file[1]);
  assert.match(readFileSync(web("public/fonts/OFL.txt"), "utf8"), /SIL OPEN FONT LICENSE/);
  assert.doesNotMatch(css + readFileSync(web("src/index.html"), "utf8"), /fonts\.(googleapis|gstatic)\.com/);
});
