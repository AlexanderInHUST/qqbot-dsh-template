FROM node:22.23.2-bookworm-slim
WORKDIR /workshop
COPY sandbox/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force && install -d -o node -g node -m 0700 /run/workshop
COPY machine.js ./
COPY sandbox/*.mjs ./
USER node
ENTRYPOINT ["node", "--max-old-space-size=32", "server.mjs"]
