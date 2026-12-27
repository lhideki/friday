import {chromium} from 'playwright';

// Keep private environment settings out of the browser process.
export function launchBrowser() {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return chromium.launch({chromiumSandbox: true, timeout: 15000, env});
}
