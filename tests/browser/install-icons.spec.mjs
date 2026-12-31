import { test, expect } from '@playwright/test';

test('Home Screen choices use distinct artwork and a transparent monochrome mask', async ({ page }) => {
  await page.goto('/install/tinted/?v=3');
  const sampleIcon = async () => page.evaluate(async () => {
    const link = document.querySelector('link[rel="apple-touch-icon"]');
    const manifest = document.querySelector('link[rel="manifest"]').href;
    const { icons } = await (await fetch(manifest)).json();
    const mask = icons.find(icon => icon.purpose === 'monochrome');
    async function sample(src) {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = image.naturalWidth;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      // Tile, button, play triangle, button.
      return [0.04, 0.29, 0.5, 0.72].map(x =>
        Array.from(ctx.getImageData(canvas.width * x, canvas.height / 2, 1, 1).data));
    }
    return { apple: await sample(link.href), mask: await sample(new URL(mask.src, manifest).href) };
  });
  const white = [255, 255, 255, 255];
  const black = [0, 0, 0, 255];
  const red = [255, 0, 0, 255];
  const tinted = await sampleIcon();
  expect(tinted.apple).toEqual([black, white, black, white]);
  expect(tinted.mask.map(pixel => pixel[3])).toEqual([0, 255, 0, 255]);
  await page.getByRole('link', { name: 'Red', exact: true }).click();
  await expect(page).toHaveURL(/\/install\/red\//);
  const standard = await sampleIcon();
  expect(standard.apple).toEqual([white, red, white, red]);
  expect(standard.mask).toEqual(tinted.mask);
});
