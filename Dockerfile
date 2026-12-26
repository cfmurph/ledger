# The API, serving the built web app on the same domain (see buildApp's `web` in apps/api/src/app.ts).
FROM node:22-slim
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY . .
# The phone app (apps/mobile) is built by EAS, not here.
RUN pnpm install --frozen-lockfile --filter '!mobile'

# Baked into the web build (see README → Customer app): the privacy page's contact, the files that let booking links open the app, and its store links.
ARG VITE_SUPPORT_EMAIL APPLE_TEAM_ID ANDROID_CERT_SHA256 VITE_APP_STORE_URL VITE_PLAY_STORE_URL
RUN pnpm --filter web build

# Amazon's certificates, to check the database is really theirs (scripts/start-aws.mjs).
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem

ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 TRUST_PROXY=true WEB_DIST=/app/apps/web/dist
EXPOSE 3000
CMD ["pnpm", "--filter", "api", "start"]
