import { spawn } from "node:child_process";
import os from "node:os";
import { Api } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import { pause } from "../ratelimit/limits.js";
import { TooLargeError } from "./download.js";

/**
 * Detect JPEG, PNG, or WebP from magic bytes in the open temp file.
 * @param {{ read: (buf: Buffer, offset: number, length: number, pos: number) => Promise<{ bytesRead: number }> }} tempFile
 * @returns {Promise<boolean>}
 */
export async function isImageFile(tempFile) {
  const header = Buffer.alloc(16);
  const { bytesRead } = await tempFile.read(header, 0, 16, 0);
  if (bytesRead < 3) return false;
  // JPEG: FF D8 FF
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytesRead >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytesRead >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return true;
  }
  return false;
}

/**
 * Run `vips thumbnail` on fd 3, stepping quality down from 65 to 20 until <= 1,000,000 bytes.
 * @param {AbortSignal | undefined} signal
 * @param {{ fd: number }} tempFile
 * @param {number} size
 * @returns {Promise<Buffer>}
 */
export async function generatePreview(signal, tempFile, size) {
  let targetSize = size;
  for (let quality = 65; quality >= 20; quality -= 15) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted");
    }
    const output = `.jpg[Q=${quality},strip,optimize_coding]`;
    const data = await runVipsThumbnail(signal, tempFile.fd, output, targetSize);
    if (data.length < 2 || data[0] !== 0xff || data[1] !== 0xd8) {
      throw new Error("libvips thumbnail: invalid JPEG output");
    }
    if (data.length <= 1_000_000) {
      return data;
    }
    targetSize = Math.floor((targetSize * 4) / 5);
  }
  throw new TooLargeError();
}

function runVipsThumbnail(signal, fd, output, size) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "vips",
      [
        "thumbnail",
        "/proc/self/fd/3",
        output,
        String(size),
        "--size",
        "down",
        "--vips-concurrency=1",
        "--vips-cache-max=0",
      ],
      {
        stdio: ["ignore", "pipe", "pipe", fd],
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: os.tmpdir(),
        },
      }
    );

    const chunks = [];
    const errChunks = [];
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("libvips thumbnail: timeout"));
    }, 60_000);

    const onAbort = () => {
      child.kill("SIGKILL");
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`libvips thumbnail: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim();
        return reject(new Error(`libvips thumbnail: exit ${code}${stderr ? `: ${stderr}` : ""}`));
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

/**
 * Generate and upload a compressed JPEG preview, returning the sent message ID.
 * @param {any} service
 * @param {AbortSignal | undefined} signal
 * @param {any} tempFile
 * @param {string} rawUrl
 * @param {(raw: string) => { message: string, entities: any[] }} sourceCaptionFn
 * @returns {Promise<number>}
 */
export async function sendPreview(service, signal, tempFile, rawUrl, sourceCaptionFn) {
  let lastErr;
  for (const size of [1280, 1024]) {
    const data = await generatePreview(signal, tempFile, size);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await pause(attempt * 2000, signal);
      }
      try {
        const file = new CustomFile("preview.jpg", data.length, "", data);
        const inputFile = await service.client.uploadFile({ file, workers: 2 });
        const { message, entities } = sourceCaptionFn(rawUrl);
        const res = await service.client.invoke(
          new Api.messages.SendMedia({
            peer: service.channel,
            media: new Api.InputMediaUploadedPhoto({ file: inputFile }),
            message,
            entities,
            randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
          })
        );
        return extractSentMessageId(res);
      } catch (err) {
        if (signal?.aborted) throw signal.reason ?? err;
        lastErr = err;
        console.warn(`WARN  Photo ${size}px attempt ${attempt + 1}: ${err.message ?? err}`);
      }
    }
  }
  throw lastErr;
}

/**
 * Extract the Telegram message ID from Updates / UpdateShortSentMessage.
 * @param {any} updates
 * @returns {number}
 */
export function extractSentMessageId(updates) {
  if (!updates) return 0;
  if (typeof updates.id === "number") return updates.id;
  if (Array.isArray(updates.updates)) {
    for (const u of updates.updates) {
      if (u instanceof Api.UpdateMessageID) return u.id;
      if (u.message?.id) return u.message.id;
    }
  }
  return 0;
}
