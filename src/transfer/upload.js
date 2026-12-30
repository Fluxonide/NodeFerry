import path from "node:path";
import mime from "mime-types";
import { Api } from "telegram";
import { HTMLParser } from "telegram/extensions/html.js";
import { CustomFile } from "telegram/client/uploads.js";
import { pause } from "../ratelimit/limits.js";
import { FILE_LIMIT, createTempFile, fetchProgress } from "./download.js";
import { isImageFile, sendPreview } from "./preview.js";

const HASHTAG_RE = /#\w+/g;

/**
 * Escape HTML special characters.
 * @param {string} s
 * @returns {string}
 */
export function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Truncate a string so its UTF-16 code unit length does not exceed 1024.
 * @param {string} s
 * @returns {string}
 */
export function truncateCaption(s) {
  if (s.length <= 1024) return s;
  let end = 1023;
  const code = s.charCodeAt(end - 1);
  // Avoid splitting a surrogate pair
  if (code >= 0xd800 && code <= 0xdbff) {
    end--;
  }
  return s.slice(0, end) + "…";
}

/**
 * Format caption HTML: bold+underline the first non-hashtag line while leaving hashtags and subsequent HTML intact.
 * @param {string} text
 * @returns {{ message: string, entities: any[] }}
 */
export function formatted(text) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.replace(HASHTAG_RE, "").trim() === "") {
      continue;
    }
    let out = "";
    const title = (part) => {
      const trimmed = part.trim();
      if (trimmed !== "") {
        out += part.replace(trimmed, `<b><u>${trimmed}</u></b>`);
      } else {
        out += part;
      }
    };
    let pos = 0;
    for (const match of line.matchAll(HASHTAG_RE)) {
      title(line.slice(pos, match.index));
      out += match[0];
      pos = match.index + match[0].length;
    }
    title(line.slice(pos));
    lines[i] = out;
    break;
  }
  const [message, entities] = HTMLParser.parse(lines.join("\n"));
  return { message, entities };
}

/**
 * Build "Source: <code>url</code>" styled caption.
 * @param {string} raw
 * @returns {{ message: string, entities: any[] }}
 */
export function sourceCaption(raw) {
  const trimmed = truncateCaption("Source: " + raw).slice("Source: ".length);
  const [message, entities] = HTMLParser.parse(`Source: <code>${escapeHtml(trimmed)}</code>`);
  return { message, entities };
}

/**
 * Build caption for an uploaded file item.
 * @param {{ url: string, caption: string }} item
 * @returns {{ message: string, entities: any[] }}
 */
export function fileCaption(item) {
  if (item.caption === item.url) {
    return sourceCaption(item.url);
  }
  if (!item.caption) {
    return { message: "", entities: [] };
  }
  return formatted(truncateCaption(item.caption));
}

/**
 * Transfer service handling downloads, previews, and Telegram uploads.
 */
export class TransferService {
  /**
   * @param {{ client: any, channel: any, replyDelayMs?: number, httpOpts?: { allowPrivate?: boolean } }} opts
   */
  constructor({ client, channel, replyDelayMs = 3000, httpOpts = {} }) {
    this.client = client;
    this.channel = channel;
    this.replyDelayMs = replyDelayMs;
    this.httpOpts = httpOpts;
  }

  /**
   * Download an item from URL and upload it (plus optional preview) to the log channel.
   * @param {AbortSignal | undefined} signal
   * @param {{ url: string, caption: string }} item
   * @param {boolean} showPreview
   * @param {(phase: string, bytes: number) => void} report
   */
  async upload(signal, item, showPreview, report) {
    const tempFile = await createTempFile();
    try {
      const name = await fetchProgress(signal, item.url, tempFile, FILE_LIMIT, report, this.httpOpts);
      const stat = await tempFile.stat();
      let replyToMsgId;

      const workingItem = { ...item };
      if (showPreview && (await isImageFile(tempFile))) {
        report("preview", 0);
        try {
          replyToMsgId = await sendPreview(this, signal, tempFile, item.url, sourceCaption);
          report("original", 0);
          if (workingItem.caption === workingItem.url) {
            workingItem.caption = "";
          }
          await pause(this.replyDelayMs, signal);
        } catch (previewErr) {
          if (signal?.aborted) throw signal.reason ?? previewErr;
          console.warn(`WARN  Preview failed, sending original only: ${previewErr.message ?? previewErr}`);
        }
      }

      // Retry original upload independently without reposting the preview.
      let inputFile;
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          await pause(attempt * 2000, signal);
        }
        try {
          const customFile =
            stat.size > 20 * 1024 * 1024
              ? new CustomFile(name, stat.size, `/proc/self/fd/${tempFile.fd}`)
              : new CustomFile(name, stat.size, "", await tempFile.readAll());
          inputFile = await this.client.uploadFile({
            file: customFile,
            workers: 2,
            onProgress: (fraction) => {
              report("↑", Math.floor(fraction * stat.size));
            },
          });
          break;
        } catch (err) {
          if (signal?.aborted) throw signal.reason ?? err;
          lastErr = err;
        }
      }
      if (!inputFile) {
        throw lastErr;
      }

      const mimeType = mime.lookup(path.posix.extname(name).toLowerCase()) || "application/octet-stream";
      const { message, entities } = fileCaption(workingItem);

      await this.client.invoke(
        new Api.messages.SendMedia({
          peer: this.channel,
          media: new Api.InputMediaUploadedDocument({
            file: inputFile,
            mimeType,
            forceFile: true,
            attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
          }),
          message,
          entities,
          replyTo: replyToMsgId ? new Api.InputReplyToMessage({ replyToMsgId }) : undefined,
          randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
        })
      );
    } finally {
      await tempFile.close();
    }
  }
}
