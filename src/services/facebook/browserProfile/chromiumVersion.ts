import Logger from '../../../utils/Logger';
import { resolvePlaywrightBrowserPath } from '../FacebookUtils';

const FALLBACK_MAJOR = 140;
let cached: Promise<number> | null = null;
let known: number | null = null;

/** The major once getChromiumMajor() has resolved, else null (never launches Chromium). */
export function knownChromiumMajor(): number | null {
  return known;
}

/** Major version of the bundled Chromium, read once per process, so profile UAs match the real engine. */
export function getChromiumMajor(): Promise<number> {
  if (!cached) {
    cached = (async () => {
      let browser: any;
      try {
        const playwright = await import('playwright');
        browser = await playwright.chromium.launch({ executablePath: resolvePlaywrightBrowserPath(), headless: true });
        const major = parseInt(String(browser.version()).split('.')[0], 10);
        known = Number.isFinite(major) && major > 0 ? major : FALLBACK_MAJOR;
        return known;
      } catch (err: any) {
        Logger.warn(`[chromiumVersion] could not read Chromium version: ${err?.message}`);
        return FALLBACK_MAJOR;
      } finally {
        if (browser) await browser.close().catch(() => {});
      }
    })();
  }
  return cached;
}
