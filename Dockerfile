FROM node:24.22.1-bookworm-slim AS ui
WORKDIR /build
COPY src/update-mode/web/package*.json src/update-mode/web/
RUN cd src/update-mode/web && npm ci
COPY src/update-mode/web/ src/update-mode/web/
COPY src/shared/banks.ts src/shared/connection-status.ts src/shared/
RUN cd src/update-mode/web && npm run typecheck && npm run build

FROM node:24.22.1-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
WORKDIR /app
ADD --checksum=sha256:6c7439981240ba7fb05c3534b4aa3ea3104ce388f300c2bbdf66884f8c554098 \
  https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_158.0.8127.88-1_arm64.deb \
  /tmp/google-chrome.deb
COPY package*.json ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && apt-get update \
    && apt-get install --no-install-recommends -y xauth xvfb /tmp/google-chrome.deb \
    && rm -f /tmp/google-chrome.deb \
    && rm -rf /var/lib/apt/lists/*
COPY src/ src/
COPY --from=ui /build/src/update-mode/web/index.html src/update-mode/web/index.html
RUN mkdir -p /state /run/bank-import && for role in bmo rogers-bank eq-bank nbdb questrade tangerine amex; do mkdir -p "/run/bank-import/$role" "/run/bank-import/writer-$role"; done && mkdir -p /run/bank-import/mail-status /run/bank-import/writer-purchase && chown -R node:node /state /run/bank-import
USER node
CMD ["node","src/update-mode/server.ts"]
