/**
 * Rasterize favicons and the Open Graph image.
 * Requires Chrome. Not part of `npm run build`, so a static host does not need it.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const svg = readFileSync(resolve(root, "public/mark.svg"), "utf8").replace(/<\?xml[^>]*>/, "");
const chrome = process.env.CHROME_PATH || "/opt/google/chrome/chrome";

const browser = await puppeteer.launch({
  executablePath: chrome,
  args: ["--no-sandbox", "--disable-gpu", "--hide-scrollbars"],
});

async function shoot(html, width, height, file) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "load" });
  await page.screenshot({
    path: resolve(root, "public", file),
    clip: { x: 0, y: 0, width, height },
    omitBackground: false,
  });
  await page.close();
  console.log(file);
}

function iconPage(size, mark) {
  return `<!doctype html><html><head><style>
    html,body{margin:0;background:#070b16}
    svg{width:100%;height:100%;display:block}
  </style></head>
  <body style="width:${size}px;height:${size}px;display:grid;place-items:center">
    <div style="width:${mark}px;height:${mark}px">${svg}</div>
  </body></html>`;
}

await shoot(iconPage(32, 32), 32, 32, "favicon-32.png");
await shoot(iconPage(180, 150), 180, 180, "apple-touch-icon.png");
await shoot(iconPage(512, 512), 512, 512, "icon-512.png");

const og = await browser.newPage();
await og.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
await og.goto(new URL("file://" + resolve(root, "scripts/og.html")).href, { waitUntil: "load" });
await og.evaluate(() => document.fonts.ready);
await og.screenshot({
  path: resolve(root, "public/og.png"),
  clip: { x: 0, y: 0, width: 1200, height: 630 },
});
console.log("og.png");

await browser.close();
