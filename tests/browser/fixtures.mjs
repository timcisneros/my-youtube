import { test as base, expect } from '@playwright/test';

let clientCount = 0;

const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, testInfo) => {
    if (process.env.PLAYWRIGHT_BASE_URL) {
      await use(extraHTTPHeaders);
      return;
    }
    // Each browser context represents its own client of the local fixture server.
    // Keep the real request limits while isolating tests that run on loopback.
    const worker = testInfo.workerIndex.toString(16);
    const client = (++clientCount).toString(16);
    await use({ ...extraHTTPHeaders, 'X-Forwarded-For': `2001:db8:${worker}::${client}` });
  },
});

export { test, expect };
