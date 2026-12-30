import fs from "node:fs";
import dotenv from "dotenv";

/**
 * Parse a positive integer ID from an environment value.
 * @param {string} key
 * @param {string | undefined} raw
 * @returns {bigint}
 */
function parsePositiveId(key, raw) {
  const s = (raw ?? "").trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`invalid ${key}`);
  }
  const n = BigInt(s);
  if (n <= 0n) {
    throw new Error(`invalid ${key}`);
  }
  return n;
}

/**
 * Load configuration from .env (if present) and process.env.
 * @param {string} [envPath=".env"]
 */
export function loadConfig(envPath = ".env") {
  if (fs.existsSync(envPath)) {
    const res = dotenv.config({ path: envPath, quiet: true });
    if (res.error) {
      throw new Error("cannot read .env, check file permissions and syntax");
    }
  }

  const apiId = Number(parsePositiveId("API_ID", process.env.API_ID));
  if (!Number.isSafeInteger(apiId)) {
    throw new Error("invalid API_ID");
  }

  const hash = process.env.API_HASH ?? "";
  const token = process.env.BOT_TOKEN ?? "";
  const port = process.env.PORT ?? "";
  if (!hash || !token) {
    throw new Error("API_HASH and BOT_TOKEN required");
  }

  const admin = parsePositiveId("ADMIN_ID", process.env.ADMIN_ID);
  const rawChannel = (process.env.LOG_CHANNEL_ID ?? "").replace(/^-100/, "");
  const channelId = parsePositiveId("LOG_CHANNEL_ID", rawChannel);

  const allowed = new Set();
  for (const part of (process.env.ALLOWED_USERS ?? "").split(",")) {
    if (!part.trim()) continue;
    allowed.add(parsePositiveId("ALLOWED_USERS", part));
  }

  return {
    apiId,
    hash,
    token,
    port,
    admin,
    channelId,
    allowed,
  };
}
