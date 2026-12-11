FROM node:22-alpine

# Zero runtime dependencies: the service uses only Node.js built-ins
# (http, zlib, crypto, fs, events, url).
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    HSP_DATA_DIR=/data \
    HSP_VOLUME_LIMIT_BYTES=16777216 \
    HSP_MAX_DECOMPRESSED_BYTES=33554432

COPY package.json ./
COPY src ./src

RUN addgroup -S hsp && adduser -S -G hsp hsp \
    && mkdir -p /data \
    && chown -hsp:hsp /data

USER hsp

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=20 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
