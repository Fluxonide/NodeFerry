# NodeFerry

A private Telegram uploader written in Node.js (GramJS over MTProto) with a single FIFO transfer worker and SQLite (`node:sqlite`) state — a 1:1 feature-complete rewrite of GoFerry.

## Quick Start

Copy `.env.example` to `.env` and fill in your credentials before starting. Keep `./data` and `.env` private, and run only one replica.

Requires Node.js 26+ (for built-in `node:sqlite` and `node:test`) and `libvips` (`libvips-tools` on Debian/Ubuntu, `vips` on Arch) for image previews.

```sh
npm install
npm test
npm start
```

Or run with Docker Compose:

```sh
docker compose up -d --build
```

## Features & Commands

- **Commands**: `/start`, `/help`, `/stats`, `/settings [on|off|en|zh]`, `/cancel`, `/d` / `/dl LIST_URL`, `/s` / `/send TEXT` or `URL [caption]`, `/del FIRST_LINK LAST_LINK`.
- **Inputs**: Direct HTTP(S) links, `.txt` document lists (up to 256 KiB / 500 URLs), Telegram photos/documents/videos (forwarded), and multi-line paired `/s` + `/d` batches.
- **Image Previews**: `vips thumbnail` generates a compressed JPEG (`Q=65` stepping down to `Q=20`, max `1280px` / `1024px`, `<= 1,000,000` bytes), posts it with the source link, waits 3s, and replies with the untouched original file.
- **Rate Limits & Queue**: Shared MTProto limiter (3s channel posts, 1.1s private messages, 150ms callbacks, 50ms file parts, plus FloodWait/SlowMode backoff) and a 32-job FIFO queue with live progress updates every 5s.
- **Health Check**: Optional HTTP server on `PORT` (`/` and `/health`).
