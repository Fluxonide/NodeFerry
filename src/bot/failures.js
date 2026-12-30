import { Api } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";

/**
 * Convert an error into a concise user-facing failure reason.
 * @param {any} err
 * @returns {string}
 */
export function failureReason(err) {
  if (!err) return "Transfer error (unknown)";
  if (typeof err.errorMessage === "string" && err.errorMessage) {
    return `Telegram ${err.errorMessage}`;
  }
  const cause = err.cause ?? err;
  if (cause?.code === "ETIMEDOUT" || cause?.name === "TimeoutError") {
    return "Timeout";
  }
  if (cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN") {
    return "DNS lookup failed";
  }
  if (
    cause?.code === "ECONNREFUSED" ||
    cause?.code === "ECONNRESET" ||
    cause?.code === "EPIPE"
  ) {
    return "Connection failed";
  }
  const msg = String(err.message ?? "");
  if (
    msg === "invalid input" ||
    msg === "invalid URL" ||
    msg === "empty download" ||
    msg === "file exceeds limit" ||
    msg === "non-public destination"
  ) {
    return msg;
  }
  if (/^HTTP \d+$/.test(msg)) {
    return msg;
  }
  return `Transfer error (${err.constructor?.name ?? typeof err})`;
}

/**
 * Record a failed item onto the progress tracker without leaking signed URLs to logs.
 * @param {import("./progress.js").Progress} p
 * @param {string} location
 * @param {string} raw
 * @param {unknown} err
 */
export function recordFailure(p, location, raw, err) {
  const reason = failureReason(err);
  console.warn(`WARN  ${location} failed · ${reason}`);
  p.failures += `\n\n${location} · ${reason}`;
  if (raw) {
    p.failures += `\n${raw}`;
  }
}

/**
 * Upload the full failure report as failed-items.txt to the requesting user.
 * @param {import("./progress.js").Progress} p
 * @param {string} details
 */
export async function sendFailureReport(p, details) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const buf = Buffer.from(details.trim(), "utf8");
    const file = new CustomFile("failed-items.txt", buf.length, "", buf);
    const inputFile = await p.bot.client.uploadFile({ file, workers: 1 });
    await p.bot.client.invoke(
      new Api.messages.SendMedia({
        peer: p.r.peer,
        media: new Api.InputMediaUploadedDocument({
          file: inputFile,
          mimeType: "text/plain",
          forceFile: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: "failed-items.txt" })],
        }),
        message: "",
        randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
      })
    );
  } catch (err) {
    console.warn(`WARN  Failure report upload failed · ${failureReason(err)}`);
    try {
      await p.bot.sendText(p.r.peer, p.r.tr("Failure report upload failed.", "失败报告上传失败。"));
    } catch {
      // ignore
    }
  } finally {
    clearTimeout(timer);
  }
}
