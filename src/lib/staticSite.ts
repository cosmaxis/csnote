import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';

const CONTENT_HASHED_ASSET = /^assets\/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const ALWAYS_REVALIDATE = /^(?:index\.html|manifest\.webmanifest|sw\.js|registerSW\.js)$/;

/**
 * Serves the Vite production build. Fails at startup when the build is missing so a
 * misconfigured deployment is caught before it takes traffic.
 */
export function registerProductionSite(app: Express, distPath: string): void {
  const indexFile = path.join(distPath, 'index.html');
  if (!fs.existsSync(indexFile)) {
    throw new Error(
      `Production build not found at ${distPath}. Run "npm run build" before starting with NODE_ENV=production.`
    );
  }

  app.use(
    express.static(distPath, {
      index: false,
      setHeaders: (res, filePath) => {
        const relative = path.relative(distPath, filePath).split(path.sep).join('/');
        if (CONTENT_HASHED_ASSET.test(relative)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (ALWAYS_REVALIDATE.test(relative)) {
          // A stale shell or service worker would pin clients to an old release.
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      },
    })
  );

  app.get('/{*path}', (req, res) => {
    // Only navigations fall back to the app shell; a missing asset must stay a 404 so
    // browsers never execute HTML as a script or stylesheet.
    if (path.extname(req.path) || !req.accepts('html')) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    // Resolved against a root: an absolute path is refused when any parent directory is hidden.
    res.sendFile('index.html', { root: distPath });
  });
}
