import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// The files that let booking links (book.html#shop) open the customer app, from the build's env. Without the env, no files: links open the page.
const appLinks = (): Plugin => ({
  name: 'app-links',
  generateBundle() {
    const { APPLE_TEAM_ID, ANDROID_CERT_SHA256 } = process.env;
    const id = 'com.ledger.customer'; // apps/mobile/app.json
    if (APPLE_TEAM_ID)
      this.emitFile({
        type: 'asset',
        fileName: '.well-known/apple-app-site-association',
        source: JSON.stringify({ applinks: { apps: [], details: [{ appID: `${APPLE_TEAM_ID}.${id}`, paths: ['/book.html'] }] } }),
      });
    if (ANDROID_CERT_SHA256)
      this.emitFile({
        type: 'asset',
        fileName: '.well-known/assetlinks.json',
        source: JSON.stringify([
          { relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: id, sha256_cert_fingerprints: ANDROID_CERT_SHA256.split(',') } },
        ]),
      });
  },
});

// Without a support address, the privacy policy sends people to the shop instead of showing a blank.
const contact = (): Plugin => ({
  name: 'contact',
  transformIndexHtml: { order: 'pre', handler: (html) => (process.env.VITE_SUPPORT_EMAIL ? html : html.replace(/<p>Questions or requests:.*<\/p>/, '<p>Questions or requests: ask the shop you book with.</p>')) },
});

export default defineConfig({
  plugins: [react(), appLinks(), contact()],
  // The staff app, the customer booking page (its own small bundle), and the customer app's privacy policy.
  build: { rollupOptions: { input: { main: 'index.html', book: 'book.html', privacy: 'privacy.html' } } },
  test: { testTimeout: 20000, coverage: { include: ['src/**/*.{ts,tsx}'], exclude: ['src/testing.tsx', 'src/**/main.tsx'], reporter: ['text'], thresholds: { lines: 90 } } },
  server: { proxy: { '/api': { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/api/, '') } } },
});
