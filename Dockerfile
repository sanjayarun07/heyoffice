# HeyOffice server image: the web app, the API, ffmpeg for video, and GenOffice for documents.
#
#   docker build -t heyoffice .
#   docker run -p 8811:8811 -v heyoffice-data:/data --env-file .env heyoffice
#
# GenOffice ships for x86_64 Linux only, so the Documents tool is in the image only when it is built for
# linux/amd64 (add `--platform linux/amd64` on an ARM machine). On other platforms, or with
# `--build-arg WITH_GENOFFICE=0`, everything else works and Documents is reported as unavailable.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG TARGETARCH
ARG WITH_GENOFFICE=1
# On a new GenOffice release change both; the checksum is the one GenOffice publishes for its own image.
ARG GENOFFICE_VERSION=0.11.0
ARG GENOFFICE_DEB_SHA256=a59241bd30dcee12314990f7d438ec2bc4a5e93c5c1c242b203361529dc44c29

RUN apt-get update \
  # fonts-liberation: the bold font the video captions are drawn with
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg tini fonts-liberation \
  && if [ "$WITH_GENOFFICE" = "1" ] && [ "$TARGETARCH" = "amd64" ]; then \
       apt-get install -y --no-install-recommends curl \
       && curl -fsSL -o /tmp/genoffice.deb \
            "https://github.com/genspark-ai/genoffice/releases/download/v${GENOFFICE_VERSION}/genoffice_${GENOFFICE_VERSION}_amd64.deb" \
       && echo "${GENOFFICE_DEB_SHA256}  /tmp/genoffice.deb" | sha256sum -c - \
       # a render starts a hidden GenOffice window, so it needs a virtual display and the libraries a desktop would have
       && apt-get install -y --no-install-recommends /tmp/genoffice.deb xvfb libgbm1 libasound2 libxkbcommon0 \
            fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
       && rm -f /tmp/genoffice.deb /opt/GenOffice/resources/app-update.yml \
       && apt-get purge -y curl && apt-get autoremove -y; \
     fi \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/skills ./skills
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/package.json /app/tsconfig.json ./

ENV NODE_ENV=production \
    HEYOFFICE_HOST=0.0.0.0 \
    HEYOFFICE_PORT=8811 \
    HEYOFFICE_DATA=/data \
    GENOFFICE_CLI=/opt/GenOffice/resources/cli/genoffice

# not root: the node user (uid 1000) owns the data folder and nothing else
RUN mkdir -p /data && chown node:node /data && chmod +x scripts/docker-entrypoint.sh
USER node
VOLUME /data
EXPOSE 8811

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HEYOFFICE_PORT||8811)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# tini passes SIGTERM on, so running turns are handed over before the container stops
ENTRYPOINT ["tini", "--", "/app/scripts/docker-entrypoint.sh"]
