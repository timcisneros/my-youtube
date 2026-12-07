import type { RequestHandler } from 'express';

const renderOffline: RequestHandler = (_req, res) => {
  void res.flushShell({ activeTab: null }).then(() => {
    res.end('<div class="offline-message"><h2>You are offline</h2><p>Connect to the internet to browse videos.</p><p><a href="/downloads">View your downloads</a></p></div></main><script src="/app.js"></script>\n</body>\n</html>');
  });
};

export { renderOffline };
