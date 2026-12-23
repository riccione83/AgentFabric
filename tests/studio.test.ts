import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { startStudio } from '../src/studio.ts';

test('Studio validates the session, streams Markdown and gates source inspection', async (t) => {
  const report =
    '## Project review\n\n| File | Result |\n| --- | --- |\n| car.py | OK |\n\n```python\nprint("Hello")\n```\n\n<img src=x onerror=alert(1)>';
  let calls = 0;
  const studio = await startStudio(
    async (prompt, _, signal, preview) => {
      calls++;
      if (prompt.includes('inspect example')) return '{"mode":"inspect","files":["src/prompt.ts"]}';
      if (prompt.includes('wait example'))
        return new Promise((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
      if (prompt.includes('delegate example') && prompt.startsWith('You are Atlas. Do not'))
        return '[{"slot":1,"name":"Ada","task":"Check example"}]';
      preview?.('ANSWER Partial text');
      await new Promise((resolve) => setTimeout(resolve, 250));
      return prompt.startsWith('You are Atlas. Check') ? report : 'ANSWER ' + report;
    },
    ['codex', 'claude'].map((name) => ({ label: name + '@localhost', execute: async () => 'worker result' })),
    undefined,
    false,
    0,
  );
  t.after(() => studio.close());
  for (const [origin, token] of [
    ['https://example.org', studio.key],
    [studio.origin, 'invalid'],
  ]) {
    const r = await fetch(studio.origin + '/info', {
      method: 'POST',
      headers: { Origin: origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 403);
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.goto(studio.origin + '/#' + studio.key);
  await page.getByText('2 of 2 agents selected').waitFor();
  assert.ok(!page.url().includes(studio.key));
  if (process.env.STUDIO_SHOTS) await page.screenshot({ path: '/tmp/af-home.png' });
  const ask = async (text: string) => {
    const field = page.getByLabel('Message Atlas');
    await field.fill(text);
    await field.press('Enter');
  };
  await ask('What is this?');
  await page.getByText('Partial text').waitFor();
  await page.locator('article table').waitFor();
  assert.equal(await page.locator('article img').count(), 0);
  assert.ok(await page.locator('article pre code').count());
  if (process.env.STUDIO_SHOTS) await page.screenshot({ path: '/tmp/af-chat.png' });
  await ask('inspect example');
  await page.getByText('Decline').click();
  await page.getByText('Cancelled. No source shared.').waitFor();
  assert.equal(calls, 2);
  await page.getByText('New chat', { exact: true }).first().click();
  await ask('delegate example');
  await page.locator('summary').filter({ hasText: 'Ada · Contribution' }).waitFor();
  await page.locator('article table').waitFor();
  await ask('wait example');
  await page.locator('.thinking').filter({ hasText: 'planning' }).waitFor();
  await page.getByTitle('Stop', { exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Turn stopped' }).waitFor();
  await page.reload();
  await page.locator('summary').filter({ hasText: 'Ada · Contribution' }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByTitle('Open sidebar').click();
  await page.locator('.new').click();
  if (process.env.STUDIO_SHOTS) await page.screenshot({ path: '/tmp/af-mobile.png' });
  assert.deepEqual(errors, []);
});
