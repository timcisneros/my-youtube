import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';

test('all install links serve the published Apple icon and YouTube monochrome asset', async ({ page }) => {
  for (const path of ['/install/', '/install/red/', '/install/tinted/']) {
    await page.goto(path);
    const icon = page.locator('link[rel="apple-touch-icon"]');
    const src = await icon.getAttribute('href');
    await expect(page.locator('main img')).toHaveAttribute('src', src);
    const png = await page.request.get(src);
    expect(createHash('sha256').update(await png.body()).digest('hex'))
      .toBe('6cc9c000699e4675fae6f80fea577413ef1590c187b5b7efaaf2e0abff370415');
    const manifest = await page.request.get(await page.locator('link[rel="manifest"]').getAttribute('href'));
    const mask = (await manifest.json()).icons.find(icon => icon.purpose === 'monochrome');
    const mono = await page.request.get(mask.src);
    expect(createHash('sha256').update(await mono.body()).digest('hex'))
      .toBe('70660cd5e4b36800f22f179cfbc6b2e45c67ec9c7531571497170c614512cd28');
  }
});
