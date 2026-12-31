import type { Express } from 'express';

// Keep the icon choice separate from authentication. A new installation can
// land on sign-in, and that session is regenerated when the user signs in.
function mountInstallIcons(app: Express) {
  app.get(['/install/tinted/', '/install/red/'], (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('install-icon', { tintedIcon: req.path.startsWith('/install/tinted') });
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    const launch = req.method === 'GET' && req.path === '/' ? req.query.appIcon : undefined;
    const saved = req.headers.cookie?.match(/(?:^|;\s*)appIcon=(red|tinted)(?:;|$)/)?.[1];
    const choice = launch === 'red' || launch === 'tinted' ? launch : saved;
    if (choice && choice !== saved) {
      res.cookie('appIcon', choice, {
        httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 365 * 24 * 60 * 60 * 1000,
      });
    }
    // iOS has no media query for the Home Screen's tint setting.
    res.locals.tintedIcon = choice ? choice === 'tinted' : /iPhone|iPad|iPod/.test(req.get('User-Agent') || '');
    res.vary('Cookie');
    res.vary('User-Agent');
    next();
  });
}

export { mountInstallIcons };
