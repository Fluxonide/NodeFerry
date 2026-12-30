import { Api } from "telegram";
import { pause } from "../ratelimit/limits.js";
import { resolveItems, split } from "../transfer/batches.js";
import { LIST_LIMIT, isRetryable, validURL } from "../transfer/download.js";
import { formatted } from "../transfer/upload.js";
import { failureReason, recordFailure } from "./failures.js";
import { Progress, bar, counts, formatDuration, shortTitle } from "./progress.js";
import { loadPreferences, showMenu } from "./ui.js";

const LINK_RE = /^https:\/\/t\.me\/c\/([0-9]+)\/([0-9]+)$/;

/**
 * Parse an inclusive range of message IDs (max 100) from two t.me/c links.
 * @param {string} s
 * @param {bigint} channelId
 * @returns {number[] | null}
 */
export function deleteIDs(s, channelId) {
  const fields = s.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 2) return null;
  const ends = [0, 0];
  for (let i = 0; i < 2; i++) {
    const m = LINK_RE.exec(fields[i]);
    if (!m || m[1] !== channelId.toString()) return null;
    const n = Number.parseInt(m[2], 10);
    if (!Number.isSafeInteger(n) || n < 1 || n > 2 ** 31 - 1) return null;
    ends[i] = n;
  }
  const count = ends[1] - ends[0] + 1;
  if (count < 1 || count > 100) return null;
  const ids = [];
  for (let i = 0; i < count; i++) {
    ids.push(ends[0] + i);
  }
  return ids;
}

/**
 * Split multi-line paired commands into individual blocks.
 * @param {{ mirror: boolean, list: any, text: string }} r
 * @returns {Array<{ text: string, cmd: string, arg: string }>}
 */
export function blocks(r) {
  if (r.mirror || r.list != null || !r.text.startsWith("/")) {
    return [{ text: r.text, cmd: "", arg: "" }];
  }
  const parts = r.text.split("\n/");
  return parts.map((part, i) => {
    const text = (i > 0 ? "/" + part : part).trim();
    const [rawCmd, arg] = split(text);
    let cmd = rawCmd.split("@")[0];
    if (cmd === "/s") cmd = "/send";
    else if (cmd === "/d") cmd = "/dl";
    return { text, cmd, arg };
  });
}

/**
 * Handle an incoming Telegram message update.
 * @param {any} bot
 * @param {any} msg
 * @param {Map<string, any>} entities
 */
export async function handleMessage(bot, msg, entities) {
  if (!msg || msg.out) return;
  if (!(msg.peerId instanceof Api.PeerUser)) return;
  const userId = BigInt(msg.peerId.userId.toString());
  if (userId !== bot.admin && !bot.allowed.has(userId)) return;

  const userEntity = entities?.get?.(msg.peerId.userId.toString());
  const peer = new Api.InputPeerUser({
    userId: msg.peerId.userId,
    accessHash: userEntity?.accessHash ?? 0n,
  });

  const r = bot.makeRequest({
    peer,
    userId,
    msg: msg.id,
    text: (msg.message ?? "").trim(),
  });
  loadPreferences(bot, r, "");

  if (msg.media instanceof Api.MessageMediaPhoto) {
    r.mirror = true;
  } else if (msg.media instanceof Api.MessageMediaDocument) {
    r.mirror = true;
    const doc = msg.media.document;
    if (doc instanceof Api.Document) {
      for (const attr of doc.attributes ?? []) {
        if (
          attr instanceof Api.DocumentAttributeFilename &&
          attr.fileName.toLowerCase().endsWith(".txt")
        ) {
          if (Number(doc.size) > LIST_LIMIT) {
            await bot.sendText(peer, r.tr("List exceeds 256 KiB", "列表超过 256 KiB"));
            return;
          }
          r.list = doc;
          r.mirror = false;
        }
      }
    }
  }

  if (!r.mirror && !r.list) {
    const [rawCmd, args] = split(r.text);
    const cmd = rawCmd.split("@")[0];
    if (cmd === "/start" || cmd === "/help" || cmd === "/stats") {
      await showMenu(bot, r, cmd.slice(1), 0);
      return;
    }
    if (cmd === "/settings") {
      const sub = args === "on" || args === "off" || args === "en" || args === "zh" ? args : "settings";
      await showMenu(bot, r, sub, 0);
      return;
    }
    if (cmd === "/cancel") {
      await showMenu(bot, r, "stop", 0);
      return;
    }
    if (cmd === "/del") {
      if (userId !== bot.admin) {
        await bot.sendText(peer, "Admin only");
        return;
      }
      const ids = deleteIDs(args, BigInt(bot.channel.channelId.toString()));
      if (!ids) {
        await bot.sendText(peer, "Use two ordered t.me/c links from the log channel (max 100 messages).");
        return;
      }
      try {
        await bot.client.invoke(
          new Api.channels.DeleteMessages({
            channel: new Api.InputChannel({
              channelId: bot.channel.channelId,
              accessHash: bot.channel.accessHash,
            }),
            id: ids,
          })
        );
        await bot.sendText(peer, `Delete request accepted for ${ids.length} messages.`);
      } catch {
        await bot.sendText(peer, "Delete failed. Check channel permissions.");
      }
      return;
    }
    if (cmd !== "/s" && cmd !== "/send" && cmd !== "/dl" && cmd !== "/d" && !validURL(cmd)) {
      await showMenu(bot, r, "help", 0);
      return;
    }
  }

  if (!bot.queue.add(userId, (signal) => processJob(bot, signal, r))) {
    await bot.sendText(peer, r.tr("Queue full", "队列已满"));
  }
}

async function runBatch(bot, signal, r, header, source, p) {
  const nlIdx = header.indexOf("\n");
  const label = nlIdx === -1 ? header : header.slice(0, nlIdx);
  const v = {
    header,
    source,
    phase: "",
    summary: "",
    startMs: Date.now(),
    retrying: false,
    total: 0,
    finished: 0,
    failed: 0,
    bytes: 0,
  };
  p.set(v);
  await p.render(false, 0);

  let items;
  try {
    items = await resolveItems(bot.files, signal, r.text, r.list, r.mirror);
  } catch (err) {
    if (signal.aborted) {
      console.info(`INFO  ${label} cancelled`);
    } else {
      recordFailure(p, `${label} · ${r.tr("input", "输入")}`, source, err);
    }
    v.summary = r.tr("Invalid or unavailable list or URL.", "列表或链接无效。");
    p.set(v);
    return [0, 1];
  }

  v.total = items.length;
  console.info(`INFO  ${label} started · ${v.total} files`);
  let lastLogMs = Date.now();

  const sendItem = async (i) => {
    const report = (phase, n) => {
      v.phase = phase;
      v.bytes = n;
      p.set(v);
    };
    report(r.mirror ? "mirror" : "↓", 0);
    if (i === 0 && !v.retrying) {
      await p.render(false, 0);
    }
    if (r.mirror) {
      await bot.client.invoke(
        new Api.messages.ForwardMessages({
          fromPeer: r.peer,
          id: [r.msg],
          toPeer: bot.channel,
          randomId: [BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER))],
        })
      );
      return;
    }
    await bot.files.upload(signal, items[i], r.preview, report);
  };

  for (let i = 0; i < items.length; i++) {
    if (signal.aborted) break;
    let err = null;
    try {
      await sendItem(i);
    } catch (e) {
      err = e;
    }

    if (err && isRetryable(err) && !signal.aborted) {
      console.warn(`WARN  ${label} · retrying file ${i + 1}/${v.total} · ${failureReason(err)}`);
      v.retrying = true;
      v.phase = "waiting";
      v.bytes = 0;
      p.set(v);
      await p.render(false, 0);
      try {
        await pause(5000, signal);
      } catch {
        break;
      }
      if (signal.aborted) break;
      err = null;
      try {
        await sendItem(i);
        p.recovered++;
        console.info(`INFO  ${label} · file ${i + 1}/${v.total} recovered`);
      } catch (e) {
        err = e;
      }
      v.retrying = false;
    }

    if (err) {
      if (signal.aborted) break;
      const location = r.zh
        ? `${label} · 文件 ${i + 1}/${v.total}`
        : `${label} · file ${i + 1}/${v.total}`;
      recordFailure(p, location, items[i].url, err);
      v.failed++;
    } else {
      try {
        bot.db.recordUpload(r.userId);
      } catch (dbErr) {
        console.error(`ERROR Could not save upload count · ${dbErr.message ?? dbErr}`);
      }
    }

    v.finished++;
    if (v.finished < v.total && Date.now() - lastLogMs >= 30_000) {
      console.info(`INFO  ${label} · ${v.finished}/${v.total} processed · ${v.failed} failed`);
      lastLogMs = Date.now();
    }
    p.set(v);
  }

  const state = signal.aborted ? "cancelled" : "complete";
  console.info(
    `INFO  ${label} ${state} · ${v.finished - v.failed} sent · ${v.failed} failed · ${formatDuration(Date.now() - v.startMs)}`
  );
  return [v.finished - v.failed, v.failed];
}

async function processJob(bot, signal, r) {
  const plan = blocks(r);
  const total = plan.filter((p) => p.cmd === "/dl").length;
  const startMs = Date.now();
  let live = null;
  let index = 0;
  let success = 0;
  let failed = 0;
  let finalHeader = "";

  try {
    const notify = async (s) => {
      try {
        await bot.sendText(r.peer, s);
      } catch {
        // ignore
      }
    };

    let title = "";
    for (const part of plan) {
      if (signal.aborted) return;
      r.text = part.text;

      if (part.cmd === "/send") {
        if (r.userId !== bot.admin) {
          await notify("Admin only");
          continue;
        }
        const [raw] = split(part.arg);
        if (!validURL(raw)) {
          if (!part.arg) {
            await notify("Usage: /s TEXT or /s URL [caption]");
            continue;
          }
          try {
            const { message, entities } = formatted(part.arg);
            await bot.client.invoke(
              new Api.messages.SendMessage({
                peer: bot.channel,
                message,
                entities,
                noWebpage: true,
                randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
              })
            );
          } catch {
            await notify("Failed to send heading.");
            continue;
          }
          const nlIdx = part.arg.indexOf("\n");
          title = nlIdx === -1 ? part.arg : part.arg.slice(0, nlIdx);
          if (title.startsWith("#")) {
            [, title] = split(title);
          }
          if (total === 0) {
            await notify("Message sent to log channel.");
          }
          continue;
        }
      }

      let header = r.tr("Transfer", "传输");
      let source = "";
      if (part.cmd === "/dl") {
        index++;
        header = r.zh ? `批次 ${index}/${total}` : `Batch ${index}/${total}`;
        if (title) {
          header += `\n${shortTitle(title)}`;
        }
        source = part.arg;
        title = "";
      }

      if (!live) {
        live = new Progress(bot, r, signal);
      }
      finalHeader = header;
      const [ok, bad] = await runBatch(bot, signal, r, header, source, live);
      success += ok;
      failed += bad;
    }
  } finally {
    if (live) {
      const label =
        total > 1
          ? r.zh
            ? `全部 ${total} 批已完成`
            : `All ${total} batches complete`
          : finalHeader;
      let summary = `${bar(success + failed, success + failed)}\n${counts(r, success, failed)} · ${formatDuration(Date.now() - startMs)}`;
      if (total <= 1 && live.view.summary) {
        summary = live.view.summary;
      }
      if (total > 1) {
        live.view.source = "";
      }
      await live.finish(label, summary);
    }
  }
}
