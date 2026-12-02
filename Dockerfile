FROM node:20-bookworm-slim

# FFmpeg (Debian build includes libwebp + libopus), git for any git-based npm deps
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -v error -encoders | grep -E "libwebp_anim|libopus"

WORKDIR /app

# postinstall runs scripts/patch-baileys.js, so scripts/ must exist before npm install
COPY package*.json ./
COPY scripts ./scripts
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

COPY . .

# Session data (auth/) must persist across container restarts
RUN mkdir -p /app/auth && chown -R node:node /app
VOLUME ["/app/auth"]

USER node
ENV NODE_ENV=production

CMD ["npm", "start"]
