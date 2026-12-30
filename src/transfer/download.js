import dns from "node:dns";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pause } from "../ratelimit/limits.js";

export const LIST_LIMIT = 256 << 10;
export const FILE_LIMIT = 2000 * 1024 * 1024; // 2000 MiB

export class TooLargeError extends Error {
  constructor() {
    super("file exceeds limit");
  }
}

export class TransientDownloadError extends Error {
  /** @param {Error} cause */
  constructor(cause) {
    super(cause.message, { cause });
  }
}

/**
 * Reports failures that occurred before any Telegram publication.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryable(err) {
  if (!err || typeof err !== "object") return false;
  if (err instanceof TransientDownloadError) return true;
  if (err.cause) return isRetryable(err.cause);
  return false;
}

/**
 * Convert an IPv4 string to a 32-bit unsigned integer.
 * @param {string} ip
 * @returns {number}
 */
function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Check whether an IPv4 address is globally routable public unicast.
 * @param {string} ip
 * @returns {boolean}
 */
function isPublicIPv4(ip) {
  const n = ipv4ToInt(ip);
  // 0.0.0.0/8 (this network)
  if ((n >>> 24) === 0) return false;
  // 10.0.0.0/8 (private)
  if ((n >>> 24) === 10) return false;
  // 100.64.0.0/10 (CGNAT)
  if ((n & 0xffc00000) >>> 0 === 0x64400000) return false;
  // 127.0.0.0/8 (loopback)
  if ((n >>> 24) === 127) return false;
  // 169.254.0.0/16 (link-local)
  if ((n >>> 16) === 0xa9fe) return false;
  // 172.16.0.0/12 (private)
  if ((n & 0xfff00000) >>> 0 === 0xac100000) return false;
  // 192.0.0.0/24 (IETF protocol assignments)
  if ((n >>> 8) === 0xc00000) return false;
  // 192.168.0.0/16 (private)
  if ((n >>> 16) === 0xc0a8) return false;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  if ((n >>> 28) >= 14) return false;
  // Azure wireserver
  if (ip === "168.63.129.16") return false;
  return true;
}

/**
 * Expand an IPv6 address into 8 16-bit groups.
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseIPv6Groups(ip) {
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];

  // Handle trailing IPv4 in IPv6 (e.g. ::ffff:10.2.3.4)
  if (tail.length > 0 && tail[tail.length - 1].includes(".")) {
    const v4 = tail.pop();
    if (!net.isIPv4(v4)) return null;
    const n = ipv4ToInt(v4);
    tail.push(((n >>> 16) & 0xffff).toString(16), (n & 0xffff).toString(16));
  } else if (parts.length === 1 && head.length > 0 && head[head.length - 1].includes(".")) {
    const v4 = head.pop();
    if (!net.isIPv4(v4)) return null;
    const n = ipv4ToInt(v4);
    head.push(((n >>> 16) & 0xffff).toString(16), (n & 0xffff).toString(16));
  }

  const missing = 8 - (head.length + tail.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 0) return null;

  const groups = [
    ...head.map((g) => parseInt(g, 16)),
    ...Array(Math.max(0, missing)).fill(0),
    ...tail.map((g) => parseInt(g, 16)),
  ];
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) {
    return null;
  }
  return groups;
}

/**
 * Validate that an IP or IP:port string refers to a public unicast address.
 * @param {string} address
 */
export function checkAddress(address) {
  let host = address.trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) throw new Error("invalid address");
    host = host.slice(1, end);
  } else {
    const firstColon = host.indexOf(":");
    const lastColon = host.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      host = host.slice(0, firstColon);
    }
  }

  if (net.isIPv4(host)) {
    if (!isPublicIPv4(host)) throw new Error("non-public destination");
    return;
  }

  if (net.isIPv6(host)) {
    const g = parseIPv6Groups(host);
    if (!g) throw new Error("invalid address");
    // Unmap ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      const v4 = `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
      if (!isPublicIPv4(v4)) throw new Error("non-public destination");
      return;
    }
    // :: (unspecified) and ::1 (loopback)
    if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) {
      throw new Error("non-public destination");
    }
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) throw new Error("non-public destination");
    // fe80::/10 (link-local)
    if ((g[0] & 0xffc0) === 0xfe80) throw new Error("non-public destination");
    // fc00::/7 (unique local / private)
    if ((g[0] & 0xfe00) === 0xfc00) throw new Error("non-public destination");
    // 64:ff9b::/96 (NAT64)
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      throw new Error("non-public destination");
    }
    return;
  }

  throw new Error("invalid address");
}

/**
 * Custom DNS lookup that blocks non-public IP addresses before connecting.
 */
function publicLookup(hostname, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  if (net.isIP(hostname)) {
    try {
      checkAddress(hostname);
    } catch (err) {
      return callback(err);
    }
    const family = net.isIPv6(hostname) ? 6 : 4;
    if (options?.all) {
      return callback(null, [{ address: hostname, family }]);
    }
    return callback(null, hostname, family);
  }
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    try {
      if (Array.isArray(address)) {
        for (const entry of address) {
          checkAddress(entry.address);
        }
      } else {
        checkAddress(address);
      }
    } catch (checkErr) {
      return callback(checkErr);
    }
    callback(null, address, family);
  });
}

/**
 * Check whether a string is a valid HTTP(S) URL without userinfo.
 * @param {string} s
 * @returns {boolean}
 */
export function validURL(s) {
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname !== "" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

/**
 * Create an unlinked temporary file handle (automatically removed on close/exit).
 * @returns {Promise<{ fd: number, close: () => Promise<void>, path: string }>}
 */
export async function createTempFile() {
  const tmpPath = path.join(os.tmpdir(), `lionfish-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const fh = await fsp.open(tmpPath, "w+");
  try {
    await fsp.unlink(tmpPath);
  } catch (err) {
    await fh.close();
    throw err;
  }
  return {
    fd: fh.fd,
    path: tmpPath,
    async truncate() {
      await fh.truncate(0);
    },
    async write(buf, offset, length, position) {
      return fh.write(buf, offset, length, position);
    },
    async read(buf, offset, length, position) {
      return fh.read(buf, offset, length, position);
    },
    async readAll() {
      const stat = await fh.stat();
      const buf = Buffer.allocUnsafe(stat.size);
      let pos = 0;
      while (pos < stat.size) {
        const { bytesRead } = await fh.read(buf, pos, stat.size - pos, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
      }
      return buf.subarray(0, pos);
    },
    async stat() {
      return fh.stat();
    },
    async close() {
      await fh.close();
    },
  };
}

/**
 * Parse filename from Content-Disposition header or fallback URL path.
 * @param {string | undefined} disposition
 * @param {URL} finalUrl
 * @returns {string}
 */
function extractFilename(disposition, finalUrl) {
  let name = path.posix.basename(finalUrl.pathname);
  if (disposition) {
    const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(disposition);
    const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(disposition);
    const rawName = starMatch?.[1]
      ? decodeURIComponent(starMatch[1].trim())
      : (plainMatch?.[1] ?? plainMatch?.[2] ?? "").trim();
    if (rawName) {
      name = path.posix.basename(rawName.replace(/\\/g, "/"));
    }
  }
  if (!name || name === "/" || name === "." || name === ".." || name.length > 240) {
    return "download";
  }
  return name;
}

/**
 * Perform a single HTTP(S) GET request, following up to 10 redirects with public-IP checks.
 * @param {string} rawUrl
 * @param {Record<string, string>} headers
 * @param {AbortSignal} [signal]
 * @param {{ allowPrivate?: boolean }} [opts]
 * @returns {Promise<{ res: http.IncomingMessage, finalUrl: URL }>}
 */
function requestWithRedirects(rawUrl, headers, signal, opts = {}) {
  const maxRedirects = 10;

  function step(currentUrl, hops) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(signal.reason ?? new Error("Aborted"));
      }
      const parsed = new URL(currentUrl);
      const mod = parsed.protocol === "https:" ? https : http;
      const req = mod.request(
        parsed,
        {
          method: "GET",
          headers,
          signal,
          lookup: opts.allowPrivate ? undefined : publicLookup,
          timeout: 30_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (hops >= maxRedirects) {
              return reject(new Error("too many redirects"));
            }
            let nextUrl;
            try {
              nextUrl = new URL(res.headers.location, parsed).toString();
            } catch {
              return reject(new Error("invalid redirect URL"));
            }
            if (!validURL(nextUrl)) {
              return reject(new Error("invalid URL"));
            }
            resolve(step(nextUrl, hops + 1));
            return;
          }
          resolve({ res, finalUrl: parsed });
        }
      );
      req.on("timeout", () => {
        req.destroy(Object.assign(new Error("response header timeout"), { code: "ETIMEDOUT" }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  return step(rawUrl, 0);
}

/**
 * Download a URL into an open temp file with retries, size limits, and progress reporting.
 * @param {AbortSignal | undefined} signal
 * @param {string} raw
 * @param {Awaited<ReturnType<typeof createTempFile>>} tempFile
 * @param {number} limit
 * @param {((phase: string, bytes: number) => void) | null} report
 * @param {{ allowPrivate?: boolean }} [opts]
 * @returns {Promise<string>}
 */
export async function fetchProgress(signal, raw, tempFile, limit, report, opts = {}) {
  if (!validURL(raw)) {
    throw new Error("invalid URL");
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await pause(attempt * 1000, signal);
    }
    await tempFile.truncate();
    const u = new URL(raw);
    const origin = `${u.protocol}//${u.host}`;
    const headers = {
      Referer: `${origin}/`,
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      Accept: limit === LIST_LIMIT ? "text/plain,text/html,*/*" : "image/*,video/*,*/*",
    };
    if (limit !== LIST_LIMIT) {
      headers.Origin = origin;
    }

    const attemptCtrl = new AbortController();
    const overallTimer = setTimeout(() => {
      attemptCtrl.abort(Object.assign(new Error("download timeout"), { code: "ETIMEDOUT" }));
    }, 45 * 60 * 1000);
    const onParentAbort = () => attemptCtrl.abort(signal.reason ?? new Error("Aborted"));
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const { res, finalUrl } = await requestWithRedirects(raw, headers, attemptCtrl.signal, opts);
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        res.resume();
        lastErr = new Error(`HTTP ${status}`);
        if (status === 408 || status === 429 || status >= 500) {
          lastErr = new TransientDownloadError(lastErr);
        }
        if (status < 500 && status !== 429) {
          break;
        }
        continue;
      }

      const contentLength = Number(res.headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > limit) {
        res.destroy();
        throw new TooLargeError();
      }

      let written = 0;
      let streamErr = null;
      try {
        for await (const chunk of res) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (written + buf.length > limit) {
            res.destroy();
            throw new TooLargeError();
          }
          await tempFile.write(buf, 0, buf.length, written);
          written += buf.length;
          if (report) report("↓", written);
        }
      } catch (err) {
        streamErr = err;
      }

      if (streamErr) {
        if (streamErr instanceof TooLargeError) throw streamErr;
        lastErr = streamErr;
        continue;
      }
      if (written === 0) {
        throw new Error("empty download");
      }
      return extractFilename(res.headers["content-disposition"], finalUrl);
    } catch (err) {
      if (err instanceof TooLargeError || err.message === "invalid URL" || err.message === "empty download") {
        throw err;
      }
      if (signal?.aborted) {
        throw signal.reason ?? err;
      }
      lastErr = err;
    } finally {
      clearTimeout(overallTimer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  if (
    lastErr &&
    (lastErr.code === "ETIMEDOUT" ||
      lastErr.code === "ECONNRESET" ||
      lastErr.code === "ECONNREFUSED" ||
      lastErr.code === "EPIPE" ||
      lastErr.code === "ENOTFOUND" ||
      lastErr.message?.includes("aborted") ||
      lastErr.message?.includes("premature close"))
  ) {
    throw new TransientDownloadError(lastErr);
  }
  throw lastErr;
}
