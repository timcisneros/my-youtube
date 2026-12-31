import type { Express } from 'express';

function mountInstallIcons(app: Express) {
  // Existing bookmarks and older workers can still request either former style.
  app.get(['/install/', '/install/tinted/', '/install/red/'], (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('install-icon');
  });
  app.get(['/install/red/apple-touch-icon.png', '/install/tinted/apple-touch-icon.png'],
    (_req, res) => res.redirect('/apple-touch-icon.png?v=5'));
  for (const file of ['manifest.json', 'icon-192.png', 'icon-512.png']) {
    app.get('/install/tinted/' + file, (_req, res) => res.redirect('/' + file + '?v=5'));
  }
}

export { mountInstallIcons };
