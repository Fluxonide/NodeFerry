import { LIST_LIMIT, TooLargeError, createTempFile, fetchProgress, validURL } from "./download.js";

const LIST_URLS = /https?:\/\/[^\s]+/g;

/**
 * Split a string on the first whitespace character, returning [head, trimmedTail].
 * @param {string} s
 * @returns {[string, string]}
 */
export function split(s) {
  const idx = s.search(/[ \t\r\n]/);
  if (idx < 0) return [s, ""];
  return [s.slice(0, idx), s.slice(idx).trim()];
}

/**
 * Parse whitespace-separated HTTP(S) URLs (up to 500) from a list string.
 * @param {string} s
 * @returns {Array<{ url: string, caption: string }>}
 */
export function parseList(s) {
  const cleaned = s.replace(/^\ufeff/, "").trim();
  if (!cleaned) throw new Error("invalid input");
  const fields = cleaned.split(/\s+/);
  if (fields.length === 0 || fields.length > 500) {
    throw new Error("invalid input");
  }
  const out = [];
  for (const raw of fields) {
    if (!validURL(raw)) {
      throw new Error("invalid input");
    }
    out.push({ url: raw, caption: raw });
  }
  return out;
}

/**
 * Parse items from a command, Telegram .txt document, or mirrored message.
 * @param {object} service
 * @param {AbortSignal | undefined} signal
 * @param {string} text
 * @param {any} listDoc
 * @param {boolean} mirror
 * @returns {Promise<Array<{ url: string, caption: string }>>}
 */
export async function resolveItems(service, signal, text, listDoc, mirror) {
  if (mirror) {
    return [{ url: "", caption: "" }];
  }
  if (listDoc) {
    let total = 0;
    const chunks = [];
    const buf = await service.client.downloadMedia(listDoc, {
      progressCallback: (received) => {
        total = Number(received);
        if (total > LIST_LIMIT) {
          throw new TooLargeError();
        }
      },
    });
    if (!buf || buf.length > LIST_LIMIT) {
      throw new TooLargeError();
    }
    chunks.push(buf);
    return parseList(Buffer.concat(chunks).toString("utf8"));
  }
  return commandItems(service, signal, text);
}

/**
 * Parse items from a text command (/s, /send, /d, /dl, or raw URL list).
 * @param {object} service
 * @param {AbortSignal | undefined} signal
 * @param {string} text
 * @returns {Promise<Array<{ url: string, caption: string }>>}
 */
export async function commandItems(service, signal, text) {
  const [rawCmd, arg] = split(text);
  const cmd = rawCmd.split("@")[0];
  switch (cmd) {
    case "/send":
    case "/s": {
      const [raw, caption] = split(arg);
      if (!validURL(raw)) {
        throw new Error("invalid input");
      }
      return [{ url: raw, caption }];
    }
    case "/dl":
    case "/d": {
      const tempFile = await createTempFile();
      try {
        await fetchProgress(signal, arg, tempFile, LIST_LIMIT, null, service.httpOpts);
        const data = (await tempFile.readAll()).toString("utf8");
        const matches = data.match(LIST_URLS) ?? [];
        return parseList(matches.join(" "));
      } finally {
        await tempFile.close();
      }
    }
    default:
      return parseList(text);
  }
}
