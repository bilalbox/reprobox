const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const base = 'http://127.0.0.1:17878';
    assert.equal((await fetch(base)).status, 401);
    const page = await browser.newPage({
      httpCredentials: { username: 'reprobox', password: process.env.REPROBOX_CONSOLE_PASSWORD },
    });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.getByRole('status').filter({ hasText: /^Connected$/ }).waitFor();
    const command = page.getByRole('textbox', { name: 'Command' });
    await page.locator('#output').filter({ hasText: '/home/curl_user' }).waitFor({ timeout: 25000 });
    await command.fill('printf "%s%s\\n" REPROBOX- BROWSER-OK');
    await command.press('Enter');
    await page.locator('#output').filter({ hasText: 'REPROBOX-BROWSER-OK' }).waitFor({ timeout: 25000 });
    await command.fill('curl -fsS --cacert /reprobox/ca.crt --cert /reprobox/client.crt --key /reprobox/client.key https://server:8443/');
    await command.press('Enter');
    await page.waitForFunction(() => document.querySelector('#output').textContent.split(/\r?\n/).includes('reprobox'));
    await command.fill('exit');
    await command.press('Enter');
    await page.getByRole('status').filter({ hasText: /^Disconnected$/ }).waitFor();
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await page.locator('#output').filter({ hasText: '/home/curl_user' }).waitFor({ timeout: 25000 });
    await command.fill('printf "%s%s\\n" REPROBOX- RECONNECT-OK');
    await command.press('Enter');
    await page.locator('#output').filter({ hasText: 'REPROBOX-RECONNECT-OK' }).waitFor({ timeout: 25000 });
    console.log('PASS authenticated browser PTY, mTLS from browser shell, and reconnect');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
