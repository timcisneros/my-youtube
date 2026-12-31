import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';

test('all install links use only the manifest and published YouTube artwork', async ({ page }) => {
  for (const path of ['/install/', '/install/red/', '/install/tinted/']) {
    await page.goto(path);
    await expect(page.locator('link[rel*="icon"]')).toHaveCount(0);
    const manifest = await page.request.get(await page.locator('link[rel="manifest"]').getAttribute('href'));
    const { icons } = await manifest.json();
    const normal = icons.filter(icon => !icon.purpose || icon.purpose === 'any');
    await expect(page.locator('main img')).toHaveAttribute('src', normal.find(icon => icon.sizes === '192x192').src);

    const hashes = {};
    for (const icon of icons) {
      const png = await page.request.get(icon.src);
      hashes[(icon.purpose || 'any') + ' ' + icon.sizes] = createHash('sha256').update(await png.body()).digest('hex');
    }
    expect(hashes).toEqual({
      'any 192x192': '166dcb4387a4b9e82838228049ebcf680320027373eb5029941c9eba58837ae2',
      'any 512x512': '7528e55f8c5d61fdcbfe2f83215f362e7c436e4875c2776dc6e1e4a7f534241e',
      'maskable 512x512': '463154bfcbc3bbc77b64a4b5825a6cc143377f2422c575686be16871d3a7a615',
      'monochrome 512x512': '70660cd5e4b36800f22f179cfbc6b2e45c67ec9c7531571497170c614512cd28',
    });
  }
});
