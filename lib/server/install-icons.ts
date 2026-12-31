import type { Express } from 'express';

function mountInstallIcons(app: Express) {
  // Existing bookmarks and older workers can still request either former style.
  app.get(['/install/', '/install/tinted/', '/install/red/'], (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('install-icon');
  });
  app.get('/install/tinted/manifest.json', (_req, res) => res.redirect('/manifest.json?v=6'));
  for (const file of ['icon-192.png', 'icon-512.png']) {
    app.get('/install/tinted/' + file, (_req, res) => res.redirect('/' + file + '?v=5'));
  }
}

export { mountInstallIcons };
