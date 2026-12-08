import type { ExpoConfig } from 'expo/config';

// Booking links on the shop's site (https://APP_DOMAIN/book.html#shop) open the app when it's installed.
// Set APP_DOMAIN when building for the stores; the site must serve /.well-known/apple-app-site-association and assetlinks.json (the API does, see README).
const domain = process.env.APP_DOMAIN;

export default ({ config }: { config: ExpoConfig }): ExpoConfig => ({
  ...config,
  ios: { ...config.ios, ...(domain && { associatedDomains: [`applinks:${domain}`] }) },
  android: {
    ...config.android,
    ...(domain && {
      intentFilters: [{ action: 'VIEW', autoVerify: true, data: [{ scheme: 'https', host: domain, pathPrefix: '/book.html' }], category: ['BROWSABLE', 'DEFAULT'] }],
    }),
  },
});
