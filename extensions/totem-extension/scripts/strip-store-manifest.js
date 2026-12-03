#!/usr/bin/env node
/**
 * Strip store-incompatible fields from the production manifest.
 *
 * The Chrome Web Store build is updated by the Store, not by the GitHub
 * release channel. Keeping `update_url` would leave a second, unreviewed
 * update path, and `api.github.com` is only needed by the direct-download
 * update checker. The Store also rejects a manifest `key` field. All three are
 * removed here; the source manifest keeps them for direct-download builds.
 *
 * Usage: run automatically by `npm run build:store` after webpack.
 */

const fs = require('node:fs');
const path = require('node:path');

const manifestPath = path.join(__dirname, '..', 'dist', 'manifest.json');
const raw = fs.readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(raw);

delete manifest.update_url;
delete manifest.key;

if (Array.isArray(manifest.host_permissions)) {
  manifest.host_permissions = manifest.host_permissions.filter(
    (permission) => permission !== 'https://api.github.com/*',
  );
}

if (manifest.update_url || manifest.key || JSON.stringify(manifest).includes('api.github.com')) {
  console.error('store-manifest: update_url, key or api.github.com is still present');
  process.exit(1);
}

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(
  `store-manifest: removed update_url, key and api.github.com; ${manifest.host_permissions.length} host permissions remain`,
);
