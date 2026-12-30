FROM node:26-bookworm-slim
ARG BOT_VERSION=dev
RUN apt-get update && apt-get install -y --no-install-recommends libvips-tools && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY assets/ ./assets/
COPY src/ ./src/
COPY test/ ./test/
RUN mkdir -p data && chown -R node:node /app
USER node
RUN npm test
ENV BOT_VERSION=${BOT_VERSION} PORT=10000
EXPOSE 10000
ENTRYPOINT ["node", "src/main.js"]
