FROM node:22-alpine

WORKDIR /app

# Install production dependencies first for fast Docker layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source
COPY src ./src
COPY public ./public

# Prepare persistent storage directories (mount a cloud volume at /storage)
RUN mkdir -p /storage/auth_info /storage/data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV AUTH_DIR=/storage/auth_info
ENV DATA_DIR=/storage/data
ENV DEFAULT_COUNTRY_CODE=91
ENV DEFAULT_PAIR_PHONE=919369416506
ENV MIN_SEND_DELAY_MS=1500

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["node", "src/server.js"]
