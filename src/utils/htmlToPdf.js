// HTML → PDF with a headless Chrome/Edge (Puppeteer). Used so a downloaded
// letter is the SAME document as its on-screen preview (one HTML template,
// no second hand-drawn PDF layout to keep in sync).
//
// Browser lookup: PUPPETEER_EXECUTABLE_PATH / CHROME_PATH → Puppeteer's own
// downloaded Chrome → a Chrome/Edge/Chromium installed on the machine.
// If none is found, htmlToPdf() returns null and the caller falls back.
const fs = require("fs");

let puppeteer = null;
try { puppeteer = require("puppeteer"); } catch { /* optional dependency */ }

const CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

let executable;          // undefined = not looked up yet, null = none available
function findExecutable() {
  if (executable !== undefined) return executable;
  executable = null;
  if (!puppeteer) return executable;
  for (const c of CANDIDATES) if (c && fs.existsSync(c)) return (executable = c);
  try {
    const own = puppeteer.executablePath();
    if (own && fs.existsSync(own)) executable = own;
  } catch { /* Puppeteer's Chrome not downloaded */ }
  return executable;
}

let browserPromise = null;
let idleTimer = null;
async function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        executablePath: findExecutable(),
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
      })
      .catch((err) => { browserPromise = null; throw err; });
  }
  const browser = await browserPromise;
  // close the browser after a quiet minute (frees ~100 MB of RAM)
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const p = browserPromise; browserPromise = null;
    p && p.then((b) => b.close()).catch(() => {});
  }, 60_000);
  return browser;
}

/** true when a headless browser is available on this server */
function canRenderPdf() {
  return !!findExecutable();
}

/**
 * Render a full HTML document to an A4 PDF buffer, or null when no browser
 * is available / rendering fails (caller should fall back).
 * @param {string} html  complete HTML document (use <base href> for relative URLs)
 * @param {{timeoutMs?: number, fitOnePageSlack?: number}} [opts]
 */
async function htmlToPdf(html, { timeoutMs = 20000, fitOnePageSlack = 0 } = {}) {
  if (!canRenderPdf()) return null;
  let page;
  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await page.setContent(html, { waitUntil: "networkidle0", timeout: timeoutMs });
    await page.evaluateHandle("document.fonts.ready");
    // fitOnePageSlack (e.g. 0.15): content up to 15% taller than one A4
    // page is scaled down to fit on it, instead of spilling a few lines
    // (or just the footer) onto an almost-empty second page
    let scale = 1;
    if (fitOnePageSlack > 0) {
      await page.emulateMediaType("print");
      await page.setViewport({ width: 794, height: 1123 }); // A4 at 96 dpi
      const ratio = await page.evaluate(() => document.documentElement.scrollHeight / 1123);
      if (ratio > 1 && ratio <= 1 + fitOnePageSlack) scale = Math.max(0.1, Math.floor((1 / ratio) * 1000) / 1000 - 0.005);
    }
    const pdf = await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true, scale, timeout: timeoutMs });
    return Buffer.from(pdf);
  } catch (err) {
    console.error("htmlToPdf failed —", err.message);
    return null;
  } finally {
    if (page) page.close().catch(() => {});
  }
}

module.exports = { htmlToPdf, canRenderPdf };
