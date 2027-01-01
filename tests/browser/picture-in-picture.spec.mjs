import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

test.use({ viewport: { width: 320, height: 690 }, hasTouch: true, isMobile: true });

const controls = buildSync({
  stdin: {
    contents: `
      export { createWatchControls } from './player/watch-page/controls.js';
      export { createWatchLifecycle } from './player/watch-page/lifecycle.js';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, format: 'iife', globalName: 'Watch', write: false,
}).outputFiles[0].text;

async function mount(page, { standalone = true, supported = false, response = 'success' } = {}) {
  await page.route('https://watch.test/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<meta name="viewport" content="width=device-width, initial-scale=1">
      <div class="player-embed player-ready" id="player-container">
        <video class="player-video" playsinline></video>
      </div>`,
  }));
  await page.goto('https://watch.test/watch?v=IPHONEPIP01&t=4&token=private#extra');
  await page.addStyleTag({ path: 'public/style.css' });
  await page.addScriptTag({ content: controls });
  await page.evaluate(({ standalone, supported, response }) => {
    const container = document.getElementById('player-container');
    const video = container.querySelector('video');
    const state = window.pipTest = { live: false, supported, time: 17.1, requests: 0 };
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: standalone });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async url => { state.copied = url; },
    } });
    Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => state.pip });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => state.time });
    Object.defineProperty(video, 'webkitSupportsFullscreen', { configurable: true, value: true });
    Object.defineProperty(video, 'webkitPresentationMode', { configurable: true, get: () => state.mode });
    video.webkitSupportsPresentationMode = () => state.supported;
    video.requestPictureInPicture = async () => {
      state.requests++;
      if (response === 'reject') throw new DOMException('Unavailable', 'NotSupportedError');
      if (response === 'silent') return;
      state.pip = video;
      video.dispatchEvent(new Event('enterpictureinpicture'));
    };
    document.exitPictureInPicture = async () => {
      state.pip = null;
      video.dispatchEvent(new Event('leavepictureinpicture'));
    };
    video.webkitEnterFullscreen = () => {
      state.mode = 'fullscreen';
      video.dispatchEvent(new Event('webkitbeginfullscreen'));
    };
    container.requestFullscreen = () => { state.containerRequested = true; };
    const lifetime = Watch.createWatchLifecycle();
    Watch.createWatchControls({
      ...lifetime, video, container, player: {}, engine: {}, setPlayerGlobal() {},
      bootstrap: { videoId: 'IPHONEPIP01', requestedPlaylistId: 'PL123', requestedPlaylistIndex: 3, streamToken: 'secret' },
      isLivePlayback: () => state.live,
      queuePreferences: { seamlessHandoffPolicy: 'never' },
    });
    document.addEventListener('click', event => {
      const link = event.target.closest('a');
      if (!link) return;
      // Capture the requested external URL without launching another application.
      event.preventDefault();
      state.opened = link.getAttribute('href');
    });
  }, { standalone, supported, response });
}

for (const supported of [false, true]) {
  test(`Home Screen ${supported ? 'native' : 'Safari'} PiP matches the play button at each phone size`, async ({ page }) => {
    await mount(page, { supported });
    const shortcut = page.locator('.player-pip-shortcut:visible');
    for (const width of [320, 390, 430, 844]) {
      await page.setViewportSize({ width, height: width === 844 ? 390 : 844 });
      const icon = await shortcut.evaluate(button => {
        const play = document.querySelector('.player-play-btn');
        function size(el) {
          const { width, height } = el.getBoundingClientRect();
          return [width, height];
        }
        return {
          pip: [size(button), size(button.querySelector('svg'))],
          play: [size(play), size(play.querySelector('svg'))],
        };
      });
      expect(icon.pip).toEqual(icon.play);
    }
    // A tap just outside the small visible button still hits the 44px target.
    await page.setViewportSize({ width: 390, height: 844 });
    const box = await shortcut.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2 + 21, box.y + box.height / 2);
    if (supported) await expect(shortcut).toHaveAttribute('aria-pressed', 'true');
    else expect(await page.evaluate(() => window.pipTest.opened)).toContain('x-safari-https:');
  });
}

test('iPhone Home Screen offers Safari at the current position when WebKit vetoes PiP', async ({ page }) => {
  await mount(page);
  const shortcut = page.getByRole('link', { name: 'Use Safari for Picture in Picture' });
  await expect(shortcut).toBeVisible();
  await expect(shortcut).toHaveText('');
  await expect(shortcut.locator('svg')).toBeVisible();
  const base = 'https://watch.test/watch?v=IPHONEPIP01&list=PL123&index=3';
  await page.evaluate(() => { window.pipTest.time = 37.7; });
  await shortcut.tap();
  expect(await page.evaluate(() => window.pipTest.opened)).toBe('x-safari-' + base + '&t=37');
  await page.getByRole('button', { name: 'Settings' }).tap();
  await expect(shortcut).toBeHidden();
  const safari = page.getByRole('link', { name: /Open in Safari/ });
  await expect(safari).toBeVisible();
  await expect(page.getByRole('button', { name: /Picture in picture/ })).toHaveCount(0);
  await page.evaluate(() => { window.pipTest.time = 123.9; });
  await safari.tap();
  expect(await page.evaluate(() => window.pipTest.opened)).toBe('x-safari-' + base + '&t=123');
  const copy = page.getByRole('button', { name: 'Copy link' });
  await copy.tap();
  expect(await page.evaluate(() => window.pipTest.copied)).toBe(base + '&t=123');
  await page.evaluate(() => { window.pipTest.live = true; });
  await copy.tap();
  expect(await page.evaluate(() => window.pipTest.copied)).toBe(base);
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('Denied')); });
  await copy.tap();
  await expect(page.getByRole('status')).toHaveText(base);
  expect(await page.evaluate(() => window.pipTest.requests)).toBe(0);
  expect(await page.locator('.player-overflow-menu').evaluate(menu => menu.scrollWidth <= menu.clientWidth)).toBe(true);
});

test('iPhone fullscreen uses the native video and follows system PiP state', async ({ page }) => {
  await mount(page, { standalone: false, supported: true });
  await expect(page.locator('.player-pip-shortcut')).toHaveCount(0);
  await page.getByRole('button', { name: 'Fullscreen' }).tap();
  await expect(page.locator('.player-fullscreen-btn')).toHaveAttribute('aria-label', 'Exit fullscreen');
  expect(await page.evaluate(() => window.pipTest.containerRequested)).toBeUndefined();
  await page.evaluate(() => {
    window.pipTest.mode = 'picture-in-picture';
    document.querySelector('video').dispatchEvent(new Event('webkitpresentationmodechanged'));
  });
  await page.getByRole('button', { name: 'Settings' }).tap();
  await expect(page.getByRole('button', { name: /Picture in picture/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.player-pip-safari')).toHaveCount(0);
});

test('Home Screen keeps native PiP when it becomes available after metadata loads', async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    window.pipTest.supported = true;
    document.querySelector('video').dispatchEvent(new Event('loadedmetadata'));
  });
  const shortcut = page.getByRole('button', { name: 'Open Picture in Picture' });
  await expect(shortcut).toHaveText('');
  await expect(shortcut.locator('svg')).toBeVisible();
  await shortcut.tap();
  const exit = page.getByRole('button', { name: 'Exit Picture in Picture' });
  await expect(exit).toHaveAttribute('aria-pressed', 'true');
  await exit.tap();
  await expect(page.locator('button.player-pip-shortcut')).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => window.pipTest.opened)).toBeUndefined();
  await page.getByRole('button', { name: 'Settings' }).tap();
  await expect(page.getByRole('button', { name: /Picture in picture/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.player-pip-safari')).toBeHidden();
});

for (const response of ['reject', 'silent']) {
  test('Home Screen offers Safari without redirecting when PiP fails (' + response + ')', async ({ page }) => {
    await mount(page, { supported: true, response });
    await page.getByRole('button', { name: 'Open Picture in Picture' }).tap();
    const safari = page.getByRole('link', { name: 'Use Safari for Picture in Picture' });
    await expect(safari).toBeVisible();
    expect(await page.evaluate(() => window.pipTest.opened)).toBeUndefined();
    await safari.tap();
    expect(await page.evaluate(() => window.pipTest.opened)).toMatch(/^x-safari-https:\/\/watch\.test\/watch\?v=IPHONEPIP01&list=PL123&index=3&t=17$/);
  });
}
