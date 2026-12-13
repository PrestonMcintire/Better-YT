# Better-YT 2.0
FROM node:24-bookworm-slim

# ffmpeg merges and converts video; python3 runs yt-dlp (added in step 2).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3847 \
    BETTER_YT_DATA_DIR=/data \
    BETTER_YT_MEDIA_DIR=/media

RUN mkdir -p /data /media && chown node:node /data /media
USER node
EXPOSE 3847
VOLUME ["/data", "/media"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js"]
