# Build context: this directory (server/).
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# The model code needs no graphics card files.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev && rm -rf node_modules/onnxruntime-node/bin/*/win32 node_modules/onnxruntime-node/bin/*/darwin

# The picture model of the vault, 213 MB, checked by its hashes. Its layer changes only with the script.
FROM node:24-bookworm-slim AS model
COPY scripts/get-model.mjs /get-model.mjs
RUN node /get-model.mjs /model

FROM node:24-bookworm-slim
# ffmpeg makes the still image of a saved video.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=model /model ./model
COPY --from=build /app/dist ./dist
COPY pages ./pages
# Linked accounts (links.json), the sign-in database (auth.db), pick sessions, variant screenshots and the pick history, all mode 600. Mount a named volume here. A new named volume takes the
# owner of this directory (node), so the server can write it. Do not back up this volume: it holds
# the Cosmos login tokens.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
VOLUME ["/data"]
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
