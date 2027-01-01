import { readFileSync } from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import { test, expect } from '@playwright/test';

const VIEWS_DIR = path.resolve('views');
const PHONE_CONTEXT = {
  viewport: { width: 360, height: 800 },
  hasTouch: true,
  isMobile: true,
};

function boxesOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

const templateHelpers = {
  runtimeAssetUrl: (name) => `/${name}`,
  formatStatCount: (value) => (value ? String(value) : ''),
  formatRelativeTime: () => '2 days ago',
  cspNonce: '',
};

async function renderAppPage(viewName, activeTab, locals = {}, shellExtras = {}) {
  const shell = await ejs.renderFile(path.join(VIEWS_DIR, 'partials/shell-start.ejs'), {
    ...templateHelpers,
    activeTab,
    ...shellExtras,
  });
  const body = await ejs.renderFile(path.join(VIEWS_DIR, `${viewName}.ejs`), {
    ...templateHelpers,
    ...locals,
  });
  return `${shell}\n${body}\n</body></html>`;
}

async function mountHtmlWithStyles(page, html) {
  await page.route('**/fonts/roboto.css', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await page.route('**/api/stream/**/thumb', (route) => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#222"/></svg>',
  }));
  await page.route('**/channel/**/avatar', (route) => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><circle cx="36" cy="36" r="36" fill="#444"/></svg>',
  }));
  await page.route('**/channel/**/banner', (route) => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="200"><rect width="1200" height="200" fill="#283593"/></svg>',
  }));
  // Strip external runtime scripts for pure layout rendering so tests stay deterministic
  const cleanHtml = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  await page.goto('/auth/login');
  await page.setContent(cleanHtml);
  await page.addStyleTag({ path: 'public/style.css' });
}

test('all real EJS app pages render with two-row phone nav and zero horizontal overflow at 360px', async ({ browser }) => {
  const emptyCardMetadata = {
    durations: { VID00000001: '12:34' },
    durationSeconds: { VID00000001: 754 },
    liveStatuses: {},
    viewCounts: { VID00000001: 12345 },
    publishedAt: { VID00000001: '2026-12-30T12:00:00Z' },
    titles: {},
    channelTitles: {},
    channelIds: {},
    categoryIds: {},
    categoryTitles: {},
  };

  const pages = [
    {
      name: 'today',
      html: await renderAppPage('today', 'today', {
        videos: [{ videoId: 'VID00000001', title: 'Long Today Video Title With UnbrokenToken123456789012345678901234567890', channelTitle: 'Test Channel', publishedAt: '2026-12-30T12:00:00Z' }],
        todayCursor: 'cursor1',
        prevCursor: 'prev1',
        nextCursor: 'next1',
        cardMetadata: emptyCardMetadata,
      }),
    },
    {
      name: 'explore',
      html: await renderAppPage('explore', 'explore', {
        videos: [{ videoId: 'VID00000001', channelId: 'UC123', title: 'Explore Video Title', channelTitle: 'Explore Channel', publishedAt: '2026-12-30T12:00:00Z', reason: 'for you', topicKeys: [] }],
        personalizedTopics: [{ topicKey: 'tech', title: 'Science & Technology' }, { topicKey: 'music', title: 'Music' }, { topicKey: 'gaming', title: 'Gaming' }],
        selectedTopicKey: '',
        selectedCategoryId: '',
        selectedCategoryTitle: '',
        sessionId: 'sess-1',
        recommendationRequestId: 'req-1',
        topicFilters: [{ topic: 'rust', filter: 'boost' }],
        newSet: new Set(['VID00000001']),
        boostedSet: new Set(),
        watchLaterSet: new Set(),
        ratedMap: new Map(),
        mutedSet: new Set(),
        cardMetadata: emptyCardMetadata,
      }),
    },
    {
      name: 'activity',
      html: await renderAppPage('activity', 'activity', {
        refreshing: false,
        lookbackDays: 7,
        activities: [
          { activityId: 'act-1', kind: 'video', videoId: 'VID00000001', title: 'Activity video', channelTitle: 'Ch 1', occurredAt: '2026-12-30T12:00:00Z', canonicalPath: '/watch?v=VID00000001' },
          { activityId: 'act-2', kind: 'post', title: 'Community update', channelTitle: 'Ch 2', occurredAt: '2026-12-30T12:00:00Z', description: 'Check https://example.com/very/long/unbroken/activity/link/to/verify/wrapping', metadata: { attachmentVideoId: 'VID00000001' } },
        ],
        cardMetadata: emptyCardMetadata,
      }),
    },
    {
      name: 'subscriptions',
      html: await renderAppPage('subscriptions', 'subscriptions', {
        searchQuery: '',
        cookieOperator: true,
        items: [{ channelId: 'UC123', channelHandle: '@testchannel', title: 'A Very Long Subscribed Channel Name', description: 'Long channel description text that should clamp cleanly on small mobile viewports without pushing the unsubscribe button offscreen.' }],
        prevCursor: 'prev',
        nextCursor: 'next',
      }),
    },
    {
      name: 'playlists',
      html: await renderAppPage('playlists', 'playlists', {
        watchLater: { playlist_id: 'local_watch_later', title: 'Watch later', thumbnail_video_id: 'VID00000001', item_count_text: '3 videos' },
        playlists: [{ playlist_id: 'PL123', title: 'Saved Playlist', playlist_type: 'youtube', channel_title: 'Creator', thumbnail_video_id: 'VID00000001', item_count_text: '20 videos' }],
        prevCursor: '',
        nextCursor: 'next',
      }),
    },
    {
      name: 'playlist',
      html: await renderAppPage('playlist', 'playlists', {
        playlist: {
          playlistId: 'local_test',
          title: 'My Custom Mobile Playlist',
          channelId: '',
          channelTitle: '',
          itemCountText: '2 videos',
          items: [{ index: 1, available: true, videoId: 'VID00000001', title: 'SuperLongUnspacedPlaylistVideoTitleToVerifyMinmaxZeroOverflowGuard', channelTitle: 'Creator', lengthText: '12:34' }],
          nextPageToken: '',
        },
        isSystem: false,
        saved: true,
        isLocal: true,
        isEditable: true,
        pageToken: '',
        localPrevCursor: '',
        localNextCursor: 'next',
        nextStart: 2,
        cardMetadata: emptyCardMetadata,
      }),
    },
    {
      name: 'downloads',
      html: await renderAppPage('downloads', 'downloads', {
        downloads: [{ video_id: 'VID00000001', title: 'Downloaded Video', channel_title: 'Creator', total_bytes: 52428800, status: 'complete' }],
        streamTokens: { VID00000001: 'tok' },
        prevCursor: '',
        nextCursor: '',
        cardMetadata: emptyCardMetadata,
      }),
    },
    {
      name: 'channel',
      html: await renderAppPage('channel', '', {
        channelInfo: {
          channelId: 'UC123',
          displayId: '@mobiletest',
          title: 'ChannelWithAVeryLongNameForMobileTesting',
          verified: true,
          banner: true,
          thumbnail: true,
          subscriberCountText: '1.2M subscribers',
          videoCountText: '420 videos',
          description: 'About text https://example.com/very/long/unbroken/channel/url/path/test',
          links: [{ title: 'Website', url: 'https://example.com' }],
          country: 'US',
          joinedDateText: 'Joined Jan 1, 2020',
          viewCountText: '50M views',
          keywords: 'mobile responsive layout',
        },
        tab: 'videos',
        availableTabs: ['videos', 'shorts', 'live', 'posts', 'playlists'],
        loadState: 'loaded',
        items: [{ videoId: 'VID00000001', title: 'Channel Video', publishedAt: '2026-12-30T12:00:00Z', canonicalPath: '/watch?v=VID00000001' }],
        hasPreviousPage: true,
        nextPageToken: 'next',
        cardMetadata: emptyCardMetadata,
      }),
    },
  ];

  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    // Login view
    const loginHtml = await ejs.renderFile(path.join(VIEWS_DIR, 'login.ejs'), {
      ...templateHelpers,
      view: 'login',
      guest: false,
      username: '',
      error: '',
      code: '',
      returnTo: '/',
    });
    await mountHtmlWithStyles(page, loginHtml);
    const loginMetrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '',
      themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') || '',
      cardRect: document.querySelector('.login-card')?.getBoundingClientRect().toJSON() || null,
    }));
    expect(loginMetrics.scrollWidth).toBeLessThanOrEqual(loginMetrics.innerWidth);
    expect(loginMetrics.viewportMeta).toContain('viewport-fit=cover');
    expect(loginMetrics.themeColor).toBe('#0f0f0f');
    expect(loginMetrics.cardRect.left).toBeGreaterThanOrEqual(12);
    expect(loginMetrics.cardRect.right).toBeLessThanOrEqual(348);

    // Every authenticated EJS page at 360px
    for (const entry of pages) {
      await mountHtmlWithStyles(page, entry.html);
      const metrics = await page.evaluate(() => {
        const nav = document.querySelector('.nav');
        const brand = document.querySelector('.nav-brand');
        const logout = document.querySelector('.nav-logout');
        const links = document.querySelector('.nav-links');
        const linkEls = [...document.querySelectorAll('.nav-links a')];
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '',
          navWidth: nav?.getBoundingClientRect().width || 0,
          brandRect: brand?.getBoundingClientRect().toJSON() || null,
          logoutRect: logout?.getBoundingClientRect().toJSON() || null,
          linksRect: links?.getBoundingClientRect().toJSON() || null,
          minLinkHeight: Math.min(...linkEls.map((el) => el.getBoundingClientRect().height)),
          navPosition: nav ? getComputedStyle(nav).position : '',
        };
      });
      expect(metrics.scrollWidth, `${entry.name} overflows horizontally`).toBeLessThanOrEqual(metrics.innerWidth);
      expect(metrics.viewportMeta).toContain('viewport-fit=cover');
      expect(metrics.navWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);
      expect(metrics.brandRect.left).toBeGreaterThanOrEqual(0);
      expect(metrics.logoutRect.right).toBeLessThanOrEqual(metrics.innerWidth + 1);
      expect(metrics.linksRect.top).toBeGreaterThanOrEqual(metrics.brandRect.bottom - 2);
      expect(metrics.minLinkHeight).toBeGreaterThanOrEqual(40);
      expect(metrics.navPosition).toBe('sticky');
    }

    // Landscape phone unsticks nav to preserve vertical viewing area
    await page.setViewportSize({ width: 844, height: 390 });
    const landscapeNavPos = await page.locator('.nav').evaluate((el) => getComputedStyle(el).position);
    expect(landscapeNavPos).toBe('static');
  } finally {
    await context.close();
  }
});

test('explore touch controls are visible without hover, avoid duration badge, and prevent iOS input zoom', async ({ browser }) => {
  const html = await renderAppPage('explore', 'explore', {
    videos: [{ videoId: 'EXPLORE0001', channelId: 'UC123', title: 'Long Explore Video Title With SuperLongUnbrokenTokenToVerifyWrapping', channelTitle: 'Channel Name', publishedAt: '2026-12-30T12:00:00Z', reason: 'for you', topicKeys: [] }],
    personalizedTopics: [{ topicKey: 'music', title: 'Music' }, { topicKey: 'science', title: 'Science & Tech' }],
    selectedTopicKey: '',
    selectedCategoryId: '',
    selectedCategoryTitle: '',
    sessionId: 'sess-1',
    recommendationRequestId: 'req-1',
    topicFilters: [],
    newSet: new Set(['EXPLORE0001']),
    boostedSet: new Set(),
    watchLaterSet: new Set(),
    ratedMap: new Map([['EXPLORE0001', -1]]),
    mutedSet: new Set(),
    cardMetadata: {
      durations: { EXPLORE0001: '12:34' },
      durationSeconds: { EXPLORE0001: 754 },
      liveStatuses: {},
      viewCounts: { EXPLORE0001: 12345 },
      publishedAt: { EXPLORE0001: '2026-12-30T12:00:00Z' },
      titles: {},
      channelTitles: {},
      channelIds: {},
      categoryIds: {},
      categoryTitles: {},
    },
  });

  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    await mountHtmlWithStyles(page, html);
    await page.evaluate(() => {
      document.getElementById('topic-filter-form').style.display = 'flex';
      document.querySelector('.video-time').textContent = '2 hours ago';
    });

    const layout = await page.evaluate(() => {
      const duration = document.querySelector('.video-duration').getBoundingClientRect().toJSON();
      const buttons = {};
      for (const cls of ['dismiss-btn', 'boost-btn', 'watch-later-btn', 'rate-up-btn', 'rate-down-btn', 'mute-btn']) {
        const el = document.querySelector(`.${cls}`);
        buttons[cls] = {
          display: getComputedStyle(el).display,
          rect: el.getBoundingClientRect().toJSON(),
        };
      }
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        duration,
        buttons,
        inputFontSize: parseFloat(getComputedStyle(document.querySelector('#topic-filter-input')).fontSize),
        selectFontSize: parseFloat(getComputedStyle(document.querySelector('#topic-filter-type')).fontSize),
        timeTop: document.querySelector('.video-time').getBoundingClientRect().top,
        viewsTop: document.querySelector('.video-views').getBoundingClientRect().top,
      };
    });

    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
    expect(layout.inputFontSize).toBeGreaterThanOrEqual(16);
    expect(layout.selectFontSize).toBeGreaterThanOrEqual(16);
    expect(Math.abs(layout.timeTop - layout.viewsTop)).toBeLessThanOrEqual(2);

    for (const cls of ['dismiss-btn', 'boost-btn', 'watch-later-btn', 'rate-up-btn', 'rate-down-btn']) {
      expect(layout.buttons[cls].display).toBe('flex');
      expect(layout.buttons[cls].rect.width).toBeGreaterThanOrEqual(34);
      expect(layout.buttons[cls].rect.height).toBeGreaterThanOrEqual(34);
      expect(boxesOverlap(layout.buttons[cls].rect, layout.duration), `${cls} overlaps duration badge`).toBe(false);
    }
    expect(layout.buttons['mute-btn'].display).toBe('inline-flex');
    expect(layout.buttons['mute-btn'].rect.height).toBeGreaterThanOrEqual(30);
    await expect(page.locator('.rate-up-btn use:visible')).toHaveAttribute('href', '#thumb-up');
    await expect(page.locator('.rate-down-btn use:visible')).toHaveAttribute('href', '#thumb-down-filled');
  } finally {
    await context.close();
  }
});

test('watch ratings show the selected thumb and switch back to outlines when cleared', async ({ browser }) => {
  const html = await renderAppPage('player/video-container', null, {
    video: { videoId: 'MOBILETEST1', title: 'Rating test', likeCount: 42 },
    currentRating: 1,
    tags: [],
  }, { mainClass: 'player-page' });
  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    await page.route('**/api/**', route => route.fulfill({ json: {} }));
    await mountHtmlWithStyles(page, html);
    await page.addScriptTag({ path: 'public/app.js' });
    const up = page.getByRole('button', { name: 'Thumbs up' });
    const down = page.getByRole('button', { name: 'Thumbs down' });
    await expect(page.locator('#player-likes use:visible')).toHaveAttribute('href', '#thumb-up-small');
    await expect(up.locator('use:visible')).toHaveAttribute('href', '#thumb-up-filled');
    await expect(down.locator('use:visible')).toHaveAttribute('href', '#thumb-down');
    await down.tap();
    await expect(up).toHaveAttribute('aria-pressed', 'false');
    await expect(up.locator('use:visible')).toHaveAttribute('href', '#thumb-up');
    await expect(down.locator('use:visible')).toHaveAttribute('href', '#thumb-down-filled');
    await down.tap();
    await expect(down).toHaveAttribute('aria-pressed', 'false');
    await expect(down.locator('use:visible')).toHaveAttribute('href', '#thumb-down');
  } finally {
    await context.close();
  }
});

test('phone watch details keep ratings by the channel and make room for tags on demand', async ({ browser }) => {
  const html = await renderAppPage('player/video-container', null, {
    video: {
      videoId: 'MOBILETEST1', title: 'A long video title that wraps onto a second line',
      channelId: 'UC123', channelTitle: 'AnUnusuallyLongChannelNameThatMustTruncate',
      subscriberCount: '590K', viewCount: 4109, likeCount: 585, publishedAt: '2026-12-28',
      categoryId: '24', categoryTitle: 'Entertainment', description: 'Test description',
    },
    currentRating: 0, tags: [],
  }, { mainClass: 'player-page' });
  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    await page.route('**/api/**', route => route.fulfill({ json: {} }));
    await page.route('**/api/tags', route => route.fulfill({ json: { ok: true, tag: 'example' } }));
    await mountHtmlWithStyles(page, html);
    await page.addScriptTag({ path: 'public/app.js' });
    await page.evaluate(() => { document.querySelector('#player-transcript').hidden = false; });
    const input = page.locator('.tag-form input');
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const channel = await page.locator('.player-channel-row').boundingBox();
      const rating = await page.locator('.player-rating').boundingBox();
      expect(Math.abs(channel.y + channel.height / 2 - rating.y - rating.height / 2)).toBeLessThan(1);
      expect(channel.x + channel.width).toBeLessThan(rating.x);
      expect(rating.x + rating.width).toBeLessThanOrEqual(width);
      const transcript = await page.locator('#player-transcript').boundingBox();
      expect(transcript.y + transcript.height).toBeLessThan((await page.locator('#player-queue').boundingBox()).y);
      await expect(input).toBeHidden();
    }
    await page.getByRole('button', { name: '+ Tag' }).tap();
    await expect(input).toBeFocused();
    await input.fill('example');
    await page.locator('.tag-form button').tap();
    await expect(page.locator('.tag-badge')).toContainText('example');
    await page.getByRole('button', { name: 'Cancel' }).tap();
    await expect(input).toBeHidden();
    await expect(page.locator('.tag-badge')).toBeVisible();
    await page.locator('#player-description summary').tap();
    await expect(page.locator('#player-category')).toHaveAttribute('href', '/explore?uploadCategory=24');
    await expect(page.locator('#player-category')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('watch page player fits all controls at 360px, opens bottom-sheet menus, and supports touch tap & scrubbing', async ({ browser }) => {
  const videoContainerTemplate = readFileSync('views/player/video-container.ejs', 'utf8');
  expect(videoContainerTemplate).toContain('playsinline');

  const html = await renderAppPage('player/video-container', null, {
    video: {
      videoId: 'MOBILETEST1',
      title: 'Mobile Player Layout Test Video Title That Wraps Cleanly Across Narrow Viewports',
      channelId: 'UC123',
      channelHandle: '@longmobilechannel',
      channelTitle: 'AVeryLongChannelNameThatShouldTruncateInsteadOfOverflowingTheMobileViewport',
      subscriberCount: 1200000,
      viewCount: 1200000,
      likeCount: 45000,
      liveStatus: 'not_live',
      publishedAt: '2026-12-28T12:00:00Z',
      categoryId: '28',
      categoryTitle: 'Science & Technology',
      description: 'Link: https://example.com/very/long/unbroken/path/that/must/wrap/properly/on/small/phone/screens/without/horizontal/overflow',
    },
    currentRating: 0,
    tags: ['mobile'],
  }, { mainClass: 'player-page' });

  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    await page.route('**/api/stream/**/prefetch**', (route) => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/stream/**/dash.mpd**', (route) => route.abort());
    await page.route('**/api/stream/**/status**', (route) => route.abort());
    await page.route('**/api/sponsorblock/**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        segments: [
          { UUID: 'sb-1', category: 'sponsor', actionType: 'skip', segment: [10, 25], description: 'Sponsor read' },
        ],
      }),
    }));
    await page.route('**/api/stream/MOBILETEST1/chapters**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { start_time: 0, title: 'Intro chapter with a very long title on phone screens' },
        { start_time: 60, title: 'Second chapter' },
      ]),
    }));
    await page.route('**/api/stream/MOBILETEST1/storyboard**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: 'null',
    }));
    await page.route('**/api/stream/MOBILETEST1/poster', (route) => route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#111"/></svg>',
    }));
    await page.route('**/watch/details**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    }));

    await mountHtmlWithStyles(page, html);
    await page.evaluate(() => {
      document.getElementById('player-description').open = true;
      document.querySelector('.comments-list').innerHTML =
        '<div class="comment"><div class="comment-avatar"></div><div class="comment-body">'
        + '<div class="comment-author">Commenter</div>'
        + '<div class="comment-text">Check https://example.com/another/unbroken/comment/url/that/must/wrap/cleanly/on/mobile</div>'
        + '</div></div>';
    });
    await page.addScriptTag({ path: 'public/player-runtime-registry.js' });
    await page.addScriptTag({ path: 'public/playback-session.js' });
    await page.addScriptTag({ path: 'public/player-recovery-coordinator.js' });
    await page.addScriptTag({ path: 'public/player-abr-controller.js' });
    await page.addScriptTag({ path: 'public/native-player-engine.js' });
    await page.addScriptTag({ content: `
      localStorage.setItem('autoplay-next', '0');
      window.__mobileTest = { pauseCalls: 0, playCalls: 0, committedSeeks: [], paused: false, currentTime: 30 };
      const video = document.getElementById('player');
      Object.defineProperty(video, 'duration', { configurable: true, get: () => 4500 });
      Object.defineProperty(video, 'paused', { configurable: true, get: () => window.__mobileTest.paused });
      Object.defineProperty(video, 'ended', { configurable: true, get: () => false });
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => window.__mobileTest.currentTime,
        set: (value) => { window.__mobileTest.currentTime = Number(value) || 0; },
      });
      video.play = () => {
        window.__mobileTest.playCalls++;
        window.__mobileTest.paused = false;
        video.dispatchEvent(new Event('play'));
        return Promise.resolve();
      };
      video.pause = () => {
        window.__mobileTest.pauseCalls++;
        window.__mobileTest.paused = true;
        video.dispatchEvent(new Event('pause'));
      };
      window.__playerBootstrap = {
        videoId: 'MOBILETEST1',
        streamToken: 'test-token',
        playbackAttemptId: 'attempt-mobile-1',
        duration: 4500,
        title: 'Mobile Player Layout Test',
        channelTitle: 'Mobile Channel',
        playbackQueue: {
          source: 'recommended',
          currentIndex: 0,
          items: [
            { videoId: 'MOBILETEST1', title: 'Current video', channelTitle: 'Ch 1' },
            { videoId: 'MOBILETEST2', title: 'Queued video with a descriptive title', channelTitle: 'Ch 2' },
          ],
        },
        nativePlayerUrl: '/native-player-engine.js',
      };
    ` });
    await page.addScriptTag({ path: 'public/player-runtime.js' });
    await page.addScriptTag({ path: 'public/player-page.js' });

    await expect(page.locator('.player-controls-bar')).toBeAttached({ timeout: 10_000 });
    await page.evaluate(() => {
      const testPlayer = window._playerEngine.getPlayer();
      const tracks = [
        { id: '1080', height: 1080, width: 1920, bandwidth: 4_000_000, selectable: true, active: true },
        { id: '720', height: 720, width: 1280, bandwidth: 2_000_000, selectable: true, active: false },
        { id: '360', height: 360, width: 640, bandwidth: 700_000, selectable: true, active: false },
      ];
      testPlayer.getVariantTracks = () => tracks;
      testPlayer.getActiveVariantTrack = () => tracks.find((track) => track.active);
      testPlayer.getPresentedVariantTrack = () => tracks.find((track) => track.active);
      testPlayer.isAbrSupported = () => true;
      testPlayer.isLive = () => false;
      testPlayer.beginSeek = () => {};
      testPlayer.commitSeek = (target) => {
        window.__mobileTest.committedSeeks.push(target);
        window.__mobileTest.currentTime = target;
      };
      const container = document.getElementById('player-container');
      container.classList.remove('player-fallback');
      container.classList.add('player-ready');
      const video = document.getElementById('player');
      video.dispatchEvent(new Event('loadedmetadata'));
      video.dispatchEvent(new Event('timeupdate'));
      if (window._loadChapters) window._loadChapters();
    });

    await expect(page.locator('.player-next-btn')).toBeVisible();
    await expect(page.locator('.current-chapter')).toBeVisible();

    const phoneMetrics = await page.evaluate(() => {
      const containerRect = document.querySelector('#player-container').getBoundingClientRect().toJSON();
      const seekRect = document.querySelector('.player-seek-bar-container').getBoundingClientRect().toJSON();
      const controlSelectors = [
        '.player-play-btn',
        '.player-next-btn',
        '.player-mute-btn',
        '.player-time-display',
        '#sponsorblock-control',
        '.yt-cc-toggle',
        '.player-settings-btn',
        '.player-fullscreen-btn',
      ];
      const controls = Object.fromEntries(controlSelectors.map((selector) => {
        const el = document.querySelector(selector);
        return [selector, el ? el.getBoundingClientRect().toJSON() : null];
      }));
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        containerRect,
        seekRect,
        controls,
        tagInputFontSize: parseFloat(getComputedStyle(document.querySelector('.tag-form input')).fontSize),
        queueInputFontSize: parseFloat(getComputedStyle(document.querySelector('#player-queue-input')).fontSize),
      };
    });

    expect(phoneMetrics.scrollWidth).toBeLessThanOrEqual(phoneMetrics.innerWidth);
    expect(phoneMetrics.containerRect.left).toBeLessThanOrEqual(1);
    expect(phoneMetrics.containerRect.right).toBeGreaterThanOrEqual(phoneMetrics.innerWidth - 1);
    expect(phoneMetrics.seekRect.height).toBeGreaterThanOrEqual(28);
    expect(phoneMetrics.tagInputFontSize).toBeGreaterThanOrEqual(16);
    expect(phoneMetrics.queueInputFontSize).toBeGreaterThanOrEqual(16);

    for (const [selector, rect] of Object.entries(phoneMetrics.controls)) {
      expect(rect, `${selector} missing`).not.toBeNull();
      expect(rect.left, `${selector} clipped on left`).toBeGreaterThanOrEqual(0);
      expect(rect.right, `${selector} clipped on right`).toBeLessThanOrEqual(phoneMetrics.innerWidth + 1);
      expect(rect.width, `${selector} collapsed`).toBeGreaterThan(0);
    }

    // Settings menu opens as a spacious viewport bottom sheet (not trapped inside 202px video height)
    await page.locator('.player-settings-btn').click();
    await expect(page.locator('.player-overflow-menu')).not.toHaveClass(/player-menu-hidden/);
    const sheetMetrics = await page.locator('.player-overflow-menu').evaluate((menu) => ({
      position: getComputedStyle(menu).position,
      rect: menu.getBoundingClientRect().toJSON(),
      rowHeight: menu.querySelector('button').getBoundingClientRect().height,
    }));
    expect(sheetMetrics.position).toBe('fixed');
    expect(sheetMetrics.rect.height).toBeGreaterThan(220);
    expect(sheetMetrics.rect.left).toBeGreaterThanOrEqual(0);
    expect(sheetMetrics.rect.right).toBeLessThanOrEqual(360);
    expect(sheetMetrics.rect.bottom).toBeLessThanOrEqual(800);
    expect(sheetMetrics.rowHeight).toBeGreaterThanOrEqual(44);

    // Tapping outside bottom sheet dismisses it without pausing
    await page.locator('#player-container').evaluate((container) => {
      container.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.player-overflow-menu')).toHaveClass(/player-menu-hidden/);
    expect(await page.evaluate(() => window.__mobileTest.pauseCalls)).toBe(0);

    // Touch tap on playing video hides visible controls WITHOUT pausing, and next touch tap reveals WITHOUT pausing
    await expect(page.locator('.player-controls-container')).toHaveAttribute('shown', '');
    const player = await page.locator('#player-container').boundingBox();
    const tapVideo = () => page.touchscreen.tap(player.x + player.width / 2, player.y + player.height / 3);
    await tapVideo();
    await expect(page.locator('.player-controls-container')).not.toHaveAttribute('shown', '');
    expect(await page.evaluate(() => window.__mobileTest.pauseCalls)).toBe(0);

    await tapVideo();
    await expect(page.locator('.player-controls-container')).toHaveAttribute('shown', '');
    expect(await page.evaluate(() => window.__mobileTest.pauseCalls)).toBe(0);

    // Touch scrubbing on seek bar seeks accurately to dragged coordinate
    const scrubbedTime = await page.locator('.player-seek-bar-container').evaluate((bar) => {
      const track = bar.querySelector('.seek-track-row').getBoundingClientRect();
      const startX = track.left + track.width * 0.25;
      const endX = track.left + track.width * 0.5;
      // WebKit does not expose a constructible Touch for synthetic drags.
      function drag(target, type, clientX) {
        const point = { identifier: 3, target: bar, clientX, clientY: track.top + 2 };
        const touches = type === 'touchend' ? [] : [point];
        const event = new Event(type, { bubbles: true, cancelable: true });
        target.dispatchEvent(Object.assign(event, { touches, targetTouches: touches, changedTouches: [point] }));
      }
      drag(bar, 'touchstart', startX);
      drag(document, 'touchmove', endX);
      drag(document, 'touchend', endX);
      return window.__mobileTest.committedSeeks.at(-1);
    });
    expect(scrubbedTime).toBeGreaterThan(2100);
    expect(scrubbedTime).toBeLessThan(2400);

    // Expanded Up Next queue hides desktop drag handle and keeps items inside viewport
    await page.locator('#player-queue-collapse').click();
    const queueMetrics = await page.evaluate(() => ({
      dragDisplay: getComputedStyle(document.querySelector('.player-queue-drag')).display,
      queueRect: document.querySelector('#player-queue').getBoundingClientRect().toJSON(),
      moveHeight: document.querySelector('.player-queue-move').getBoundingClientRect().height,
    }));
    expect(queueMetrics.dragDisplay).toBe('none');
    expect(queueMetrics.queueRect.left).toBeGreaterThanOrEqual(0);
    expect(queueMetrics.queueRect.right).toBeLessThanOrEqual(360);
    expect(queueMetrics.moveHeight).toBeGreaterThanOrEqual(34);

    // Narrow 320px phone keeps all controls inside player width with zero horizontal overflow
    await page.locator('#player-queue-collapse').click();
    await page.setViewportSize({ width: 320, height: 640 });
    const narrowMetrics = await page.evaluate(() => {
      const selectors = [
        '.player-play-btn',
        '.player-next-btn',
        '.player-mute-btn',
        '.player-time-display',
        '#sponsorblock-control',
        '.yt-cc-toggle',
        '.player-settings-btn',
        '.player-fullscreen-btn',
      ];
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        controls: Object.fromEntries(selectors.map((selector) => {
          const el = document.querySelector(selector);
          return [selector, el ? el.getBoundingClientRect().toJSON() : null];
        })),
      };
    });
    expect(narrowMetrics.scrollWidth).toBeLessThanOrEqual(narrowMetrics.innerWidth);
    for (const [selector, rect] of Object.entries(narrowMetrics.controls)) {
      expect(rect.left, `${selector} clipped left at 320px`).toBeGreaterThanOrEqual(0);
      expect(rect.right, `${selector} clipped right at 320px`).toBeLessThanOrEqual(narrowMetrics.innerWidth + 1);
    }
  } finally {
    await context.close();
  }
});

test('desktop viewport preserves single-row nav and hover-only explore actions', async ({ browser }) => {
  const html = await renderAppPage('explore', 'explore', {
    videos: [{ videoId: 'DESKTEST001', channelId: 'UC123', title: 'Desktop Explore Video', channelTitle: 'Desktop Channel', publishedAt: '2026-12-30T12:00:00Z', reason: 'for you', topicKeys: [] }],
    personalizedTopics: [{ topicKey: 'tech', title: 'Tech' }],
    selectedTopicKey: '',
    selectedCategoryId: '',
    selectedCategoryTitle: '',
    sessionId: 'sess-1',
    recommendationRequestId: 'req-1',
    topicFilters: [],
    newSet: new Set(),
    boostedSet: new Set(),
    watchLaterSet: new Set(),
    ratedMap: new Map(),
    mutedSet: new Set(),
    cardMetadata: {
      durations: { DESKTEST001: '10:00' },
      durationSeconds: { DESKTEST001: 600 },
      liveStatuses: {},
      viewCounts: { DESKTEST001: 5000 },
      publishedAt: { DESKTEST001: '2026-12-30T12:00:00Z' },
      titles: {},
      channelTitles: {},
      channelIds: {},
      categoryIds: {},
      categoryTitles: {},
    },
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await mountHtmlWithStyles(page, html);
    const desktop = await page.evaluate(() => {
      const brand = document.querySelector('.nav-brand').getBoundingClientRect().toJSON();
      const firstLink = document.querySelector('.nav-links a').getBoundingClientRect().toJSON();
      const logout = document.querySelector('.nav-logout').getBoundingClientRect().toJSON();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        sameRowLinks: Math.abs(brand.top - firstLink.top) < 12,
        sameRowLogout: Math.abs(brand.top - logout.top) < 12,
        dismissDisplay: getComputedStyle(document.querySelector('.dismiss-btn')).display,
      };
    });
    expect(desktop.scrollWidth).toBeLessThanOrEqual(desktop.innerWidth);
    expect(desktop.sameRowLinks).toBe(true);
    expect(desktop.sameRowLogout).toBe(true);
    expect(desktop.dismissDisplay).toBe('none');
  } finally {
    await context.close();
  }
});

test('channel, playlist, subscriptions, and downloads layouts fit 360px phone cleanly', async ({ browser }) => {
  const context = await browser.newContext(PHONE_CONTEXT);
  const page = await context.newPage();
  try {
    await mountHtmlWithStyles(page, `<!DOCTYPE html>
      <html lang="en">
      <head><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"></head>
      <body>
      <main class="container">
        <div class="channel-banner"><img src="" alt="" width="1200" height="199"></div>
        <div class="channel-header">
          <div class="channel-avatar" style="background:#333;"></div>
          <div class="channel-heading">
            <h1>ChannelWithAVeryLongNameForMobileTesting</h1>
            <details class="channel-description" open>
              <summary>About this channel</summary>
              <dl class="channel-about-facts">
                <div><dt>Channel ID</dt><dd>UC1234567890ABCDEFGHIJKLMN</dd></div>
              </dl>
            </details>
          </div>
        </div>
        <div class="channel-tabs">
          <a class="channel-tab active" href="#">Videos</a>
          <a class="channel-tab" href="#">Shorts</a>
          <a class="channel-tab" href="#">Live</a>
          <a class="channel-tab" href="#">Posts</a>
          <a class="channel-tab" href="#">Playlists</a>
        </div>
        <div class="playlist-list">
          <div class="playlist-row playlist-row-local">
            <span class="playlist-row-index">1</span>
            <div class="playlist-row-thumb"></div>
            <div class="playlist-row-info">
              <div class="video-title">SuperLongUnspacedPlaylistVideoTitleToVerifyMinmaxZeroOverflowGuard</div>
              <div class="video-channel">Channel</div>
            </div>
            <div class="playlist-row-controls">
              <button type="button">↑</button>
              <button type="button">↓</button>
              <button type="button">&times;</button>
            </div>
          </div>
        </div>
        <div class="sub-list">
          <div class="sub-item-wrap">
            <a class="sub-item" href="/channel/UC1">
              <div class="sub-thumb" style="background:#333;"></div>
              <div class="sub-info">
                <div class="sub-title">Subscribed Channel Title</div>
                <div class="sub-desc">Long channel description text that should clamp gracefully on phone viewports without pushing the unsubscribe button offscreen.</div>
              </div>
            </a>
            <button class="unsub-btn">&times;</button>
          </div>
        </div>
        <div class="video-grid">
          <div class="video-card download-card">
            <a href="/watch?v=DL000000001">
              <div class="video-thumb-wrap"><div class="video-thumb"></div></div>
              <div class="video-info"><div class="video-title">Downloaded video</div></div>
            </a>
            <button class="offline-prepare" type="button">Make available offline</button>
            <button class="download-delete">&times;</button>
          </div>
        </div>
        <nav class="pagination"><a href="?p=1">&larr; Previous</a><a href="?p=2">Next &rarr;</a></nav>
      </main>
      </body></html>`);

    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      bannerRect: document.querySelector('.channel-banner').getBoundingClientRect().toJSON(),
      avatarRect: document.querySelector('.channel-avatar').getBoundingClientRect().toJSON(),
      subThumbRect: document.querySelector('.sub-thumb').getBoundingClientRect().toJSON(),
      unsubRect: document.querySelector('.unsub-btn').getBoundingClientRect().toJSON(),
      playlistCtrlBtnRect: document.querySelector('.playlist-row-controls button').getBoundingClientRect().toJSON(),
      offlineBtnRect: document.querySelector('.offline-prepare').getBoundingClientRect().toJSON(),
      paginationLinkRect: document.querySelector('.pagination a').getBoundingClientRect().toJSON(),
      aboutDtTop: document.querySelector('.channel-about-facts dt').getBoundingClientRect().top,
      aboutDdTop: document.querySelector('.channel-about-facts dd').getBoundingClientRect().top,
    }));

    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
    expect(metrics.bannerRect.left).toBeLessThanOrEqual(1);
    expect(metrics.bannerRect.right).toBeGreaterThanOrEqual(metrics.innerWidth - 1);
    expect(metrics.avatarRect.width).toBeCloseTo(56, 0);
    expect(metrics.avatarRect.height).toBeCloseTo(56, 0);
    expect(metrics.subThumbRect.width).toBeCloseTo(44, 0);
    expect(metrics.subThumbRect.height).toBeCloseTo(44, 0);
    expect(metrics.unsubRect.right).toBeLessThanOrEqual(metrics.innerWidth);
    expect(metrics.unsubRect.width).toBeGreaterThanOrEqual(44);
    expect(metrics.playlistCtrlBtnRect.width).toBeGreaterThanOrEqual(36);
    expect(metrics.playlistCtrlBtnRect.height).toBeGreaterThanOrEqual(36);
    expect(metrics.offlineBtnRect.height).toBeGreaterThanOrEqual(42);
    expect(metrics.offlineBtnRect.width).toBeGreaterThan(280);
    expect(metrics.paginationLinkRect.height).toBeGreaterThanOrEqual(42);
    expect(metrics.aboutDdTop).toBeGreaterThan(metrics.aboutDtTop);
  } finally {
    await context.close();
  }
});
