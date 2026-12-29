import type {Page} from 'playwright';
import type {Capture, Files} from '../../contracts/index.ts';
import {launchBrowser} from '../../platform/chromium.ts';

// No generated content has run while the isolated browser is being prepared.
export class PreviewUnavailable extends Error {
  constructor() {
    super('検査用の Chromium を準備できず、操作試験を開始できませんでした。実行環境をご確認ください。');
  }
}

// A file preview gets one isolated, disposable origin. No application
// runtime is injected. Never expose the dashboard, host files or a profile.
const offline =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'";
export async function isolatedPage(
  files: Files,
  signal: AbortSignal | undefined,
  action: (page: Page, errors: string[]) => Promise<void>,
  onError: (error: Error) => void
) {
  const extension = JSON.parse(files['spec.json']).extension;
  const type = extension === 'html' ? 'text/html' : extension === 'svg' ? 'image/svg+xml' : undefined;
  if (!type || !files['artifact.txt']) throw Error('プレビューできるファイルがありません。');
  const url = 'https://preview.invalid/result.' + extension;
  signal?.throwIfAborted();
  const browser = await launchBrowser().catch(() => {
    signal?.throwIfAborted();
    throw new PreviewUnavailable();
  });
  let supplied = false;
  const stop = () => browser.close().catch(() => {});
  signal?.addEventListener('abort', stop, {once: true});
  const watchdog = setTimeout(stop, 18000);
  try {
    signal?.throwIfAborted();
    const context = await browser.newContext({timezoneId: 'Asia/Tokyo', serviceWorkers: 'block', offline: true});
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
      const req = route.request();
      if (req.url() !== url || !req.isNavigationRequest() || req.method() !== 'GET' || req.frame().parentFrame())
        return route.abort();
      // A navigation can fail *because* of the app (e.g. an unresponsive
      // script). Keep those failures attributable to the artifact.
      await route.fulfill({
        contentType: type + '; charset=utf-8',
        headers: {'Content-Security-Policy': offline},
        body: files['artifact.txt']
      });
      supplied = true;
    });
    const page = await context.newPage();
    context.on('page', other => {
      if (other !== page) void other.close().catch(() => {});
    });
    page.on('dialog', d => void d.dismiss().catch(() => {}));
    page.setDefaultTimeout(2500);
    await page.clock.setFixedTime(new Date('2026-06-15T06:00:00Z'));
    const errors: string[] = [];
    page.on('pageerror', () => errors.push('ブラウザ例外'));
    page.on('console', msg => {
      if (msg.type() === 'error' && /Content Security Policy/i.test(msg.text()))
        errors.push('許可されていない外部参照');
    });
    await page.goto(url);
    return await action(page, errors);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!supplied) throw new PreviewUnavailable();
    return onError(error instanceof Error ? error : new Error(String(error)));
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener('abort', stop);
    await browser.close();
  }
}

// Keep both views tied to the exact tested version. A screenshot timeout
// should not turn a passing functional test into a repair request.
export async function captureViews(page: Page, capture?: Capture) {
  if (!capture) return;
  const original = page.viewportSize();
  const take = async (name: string) => {
    const png = await page.screenshot({type: 'png', animations: 'disabled', timeout: 2000}).catch(() => null);
    if (png) capture(png, name);
  };
  await take('preview.png');
  try {
    await page.setViewportSize({width: 390, height: 780});
    await take('mobile.png');
  } finally {
    if (original) await page.setViewportSize(original);
  }
}
