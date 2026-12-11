# syntax=docker/dockerfile:1
FROM node:24.22.1-bookworm-slim AS ui
WORKDIR /build
COPY src/connections/web/package*.json src/connections/web/
RUN cd src/connections/web && npm ci
COPY src/connections/web/ src/connections/web/
COPY src/shared/banks.ts src/shared/connection-status.ts src/shared/
RUN cd src/connections/web && npm run typecheck && npm run build

FROM node:24.22.1-bookworm-slim AS dependencies
WORKDIR /app
COPY package*.json ./
RUN apt-get update \
    && apt-get install --no-install-recommends -y python3 make g++ \
    && npm_config_nodedir=/usr/local npm ci --omit=dev

FROM node:24.22.1-bookworm-slim
# CloakBrowser's patched Chromium is downloaded at build time with the licence key passed
# as a build secret: docker build --secret id=cloak_license,src=$HOME/.cloakbrowser/license.key
# At run time the browser starts from CLOAKBROWSER_BINARY_PATH as built, with no download
# or update check; the binary checks CLOAKBROWSER_LICENSE_KEY itself on every launch.
ENV CLOAKBROWSER_CACHE_DIR=/opt/cloakbrowser \
    CLOAKBROWSER_AUTO_UPDATE=false
WORKDIR /app
COPY --from=dependencies /app/node_modules/ ./node_modules/
COPY package*.json ./
RUN npx playwright-core install-deps chromium \
    && apt-get update \
    && apt-get install --no-install-recommends -y xauth xvfb ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=cloak_license,required=true \
    CLOAKBROWSER_LICENSE_KEY="$(tr -d '[:space:]' < /run/secrets/cloak_license)" npx cloakbrowser install \
    && ln -s "$(node --input-type=module -e 'import { binaryInfo } from "cloakbrowser"; console.log(binaryInfo().binaryPath)')" /opt/cloakbrowser/chrome \
    && rm -f /opt/cloakbrowser/.license_cache /opt/cloakbrowser/license.key \
    && chmod -R a+rX /opt/cloakbrowser
ENV CLOAKBROWSER_BINARY_PATH=/opt/cloakbrowser/chrome
COPY src/ src/
COPY --from=ui /build/src/connections/web/index.html src/connections/web/index.html
RUN mkdir -p /state /run/browser-seat && for role in bmo rogers-bank eq-bank nbdb questrade tangerine amex; do mkdir -p "/run/bank-import/$role" "/run/bank-import/writer-$role"; done && mkdir -p /run/bank-import/mail-status /run/bank-import/writer-purchase && chown -R node:node /state /run/bank-import /run/browser-seat
USER node
CMD ["node","src/connections/server.ts"]
