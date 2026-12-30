import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Api } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import { HTMLParser } from "telegram/extensions/html.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COVER_PATH = path.resolve(__dirname, "../../assets/cover.png");

export const buildVersion = () => {
  const v = (process.env.BOT_VERSION ?? "").trim();
  return v || "dev";
};

function cbButton(label, action) {
  return new Api.KeyboardButtonCallback({
    text: label,
    data: Buffer.from(action),
  });
}

function kbRow(...buttons) {
  return new Api.KeyboardButtonRow({ buttons });
}

function inlineKeyboard(...rows) {
  return new Api.ReplyInlineMarkup({ rows });
}

/**
 * Load and optionally update a user's preferences on request r.
 * @param {any} bot
 * @param {any} r
 * @param {string} [action=""]
 * @returns {number}
 */
export function loadPreferences(bot, r, action = "") {
  const u = bot.db.preferences(r.userId, action);
  r.preview = u.preview;
  r.zh = u.language === "zh";
  return u.total;
}

/**
 * Render and send or edit an inline menu screen.
 * @param {any} bot
 * @param {any} r
 * @param {string} action
 * @param {number} editMsgId
 */
export async function showMenu(bot, r, action, editMsgId) {
  const total = loadPreferences(bot, r, action);
  const tr = (en, zh) => r.tr(en, zh);
  const id = r.userId;
  const { active, pending: waiting } = bot.queue.snapshot(id);

  let state = tr("Ready", "就绪");
  if (active) state = tr("Transferring", "传输中");
  else if (waiting > 0) state = tr("Queued", "排队中");

  let setting = tr("Off", "关");
  let toggle = "on";
  if (r.preview) {
    setting = tr("On", "开");
    toggle = "off";
  }

  const back = kbRow(cbButton(tr("‹ Home", "‹ 主页"), "home"));
  let html;
  let keys;

  switch (action) {
    case "help":
      html = tr(
        "<b>How to send</b>\n\nPaste links, attach a .txt list or forward media.\n\n<code>/d URL</code>   Download a hosted list\n/cancel   Stop your transfers\n/stats   View your queue\n/settings   Previews and language",
        "<b>发送方法</b>\n\n发送链接、.txt 文件或媒体。\n\n<code>/d 链接</code>   下载列表\n/cancel   取消传输\n/stats   查看队列\n/settings   预览和语言"
      );
      if (id === bot.admin) {
        html += tr(
          "\n\n<b>Admin</b>\n<code>/s Title</code>   Post a heading\n<code>/s URL caption</code>   Send a file\n<code>/del FIRST LAST</code>   Delete a range\n\nRepeat /s and /d on separate lines for multiple batches. /send and /dl also work.",
          "\n\n<b>管理员</b>\n<code>/s 标题</code>   发送标题\n<code>/s 链接 说明</code>   发送文件\n<code>/del 开始链接 结束链接</code>   批量删除\n\n多批次请分行发送 /s 和 /d。也支持 /send 和 /dl。"
        );
      }
      keys = inlineKeyboard(back);
      break;

    case "settings":
    case "on":
    case "off":
    case "en":
    case "zh":
      html = tr(
        "<b>Settings</b>\n\nPreviews send a compressed photo first, then the full-quality original as a file. Changes apply to new requests.",
        "<b>设置</b>\n\n开启预览后先发送压缩图片，再回复原始文件。更改适用于新任务。"
      );
      keys = inlineKeyboard(
        kbRow(cbButton(tr("Image previews · ", "图片预览 · ") + setting, toggle)),
        kbRow(cbButton(tr("✓ English", "English"), "en"), cbButton(tr("中文", "✓ 中文"), "zh")),
        back
      );
      break;

    case "stats": {
      html = r.zh
        ? `<b>我的传输</b>\n\n${state}  ·  ${waiting} 个等待中\n已发布 ${total} 个文件`
        : `<b>Your transfers</b>\n\n${state}  ·  ${waiting} queued\n${total} files published`;
      const rows = [kbRow(cbButton(tr("Refresh", "刷新"), "stats"))];
      if (active || waiting > 0) {
        rows.push(kbRow(cbButton(tr("Cancel all…", "取消全部…"), "confirm")));
      }
      rows.push(back);
      keys = inlineKeyboard(...rows);
      break;
    }

    case "confirm":
      html = tr(
        "<b>Cancel all transfers?</b>\n\nThis stops your current transfer and clears your queue. Published files stay in the channel.",
        "<b>取消全部传输？</b>\n\n停止当前任务并清空你的队列。已发布的文件不受影响。"
      );
      keys = inlineKeyboard(
        kbRow(cbButton(tr("Keep going", "继续"), "stats"), cbButton(tr("Cancel all", "取消全部"), "stop"))
      );
      break;

    case "stop":
      bot.queue.stop(id);
      html = tr("<b>Cancelled</b>\nYour queue is clear.", "<b>已取消</b>\n队列已清空。");
      keys = inlineKeyboard(back);
      break;

    default:
      html = r.zh
        ? `<b>GoFerry</b>  ·  ${buildVersion()}\n\n发送链接、.txt 列表或 Telegram 媒体。\n\n已发布 ${total} 个  ·  等待中 ${waiting} 个`
        : `<b>GoFerry</b>  ·  ${buildVersion()}\n\nSend a link, a .txt list or Telegram media.\n\n${total} published  ·  ${waiting} queued`;
      keys = inlineKeyboard(
        kbRow(cbButton(tr("Transfers", "我的传输"), "stats"), cbButton(tr("Settings", "设置"), "settings")),
        kbRow(cbButton(tr("How to send", "发送方法"), "help"))
      );
      break;
  }

  const [message, entities] = HTMLParser.parse(html);
  try {
    if (editMsgId === 0) {
      if (action === "start") {
        const coverBuf = fs.readFileSync(COVER_PATH);
        const file = new CustomFile("cover.png", coverBuf.length, "", coverBuf);
        const inputFile = await bot.client.uploadFile({ file, workers: 1 });
        await bot.client.invoke(
          new Api.messages.SendMedia({
            peer: r.peer,
            media: new Api.InputMediaUploadedPhoto({ file: inputFile }),
            message,
            entities,
            replyMarkup: keys,
            randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
          })
        );
      } else {
        await bot.client.invoke(
          new Api.messages.SendMessage({
            peer: r.peer,
            message,
            entities,
            noWebpage: true,
            replyMarkup: keys,
            randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
          })
        );
      }
    } else {
      await bot.client.invoke(
        new Api.messages.EditMessage({
          peer: r.peer,
          id: editMsgId,
          message,
          entities,
          noWebpage: true,
          replyMarkup: keys,
        })
      );
    }
  } catch (err) {
    if (err?.errorMessage === "MESSAGE_NOT_MODIFIED") {
      return;
    }
    throw err;
  }
}

/**
 * Handle an inline button callback query.
 * @param {any} bot
 * @param {any} q
 * @param {Map<string, any>} entities
 */
export async function handleCallback(bot, q, entities) {
  if (!(q.peer instanceof Api.PeerUser)) return;
  const peerUserId = BigInt(q.peer.userId.toString());
  const userId = BigInt(q.userId.toString());
  if (peerUserId !== userId || (userId !== bot.admin && !bot.allowed.has(userId))) {
    return;
  }

  const userEntity = entities?.get?.(q.userId.toString());
  const peer = new Api.InputPeerUser({
    userId: q.userId,
    accessHash: userEntity?.accessHash ?? 0n,
  });

  try {
    await bot.client.invoke(
      new Api.messages.SetBotCallbackAnswer({
        queryId: q.queryId,
      })
    );
  } catch {
    // ignore ack timeout/errors
  }

  const req = bot.makeRequest({ peer, userId });
  const action = Buffer.from(q.data).toString("utf8");

  if (action === "open_stats") {
    return showMenu(bot, req, "stats", 0);
  }
  if (action === "refresh" || action.startsWith("live:")) {
    const progress = bot.current;
    if (!progress || progress.r.userId !== userId) {
      return;
    }
    if (action === "refresh") {
      await progress.render(false, q.msgId);
      return;
    }
    if (action !== `live:${progress.r.msg}`) {
      return;
    }
    const { active } = bot.queue.snapshot(userId);
    if (!active) return;
    return showMenu(bot, req, "confirm", 0);
  }

  return showMenu(bot, req, action, q.msgId);
}

/**
 * Register localized bot commands for default users and admin.
 * @param {any} bot
 */
export async function registerCommands(bot) {
  const baseEN = [
    new Api.BotCommand({ command: "start", description: "Open main menu" }),
    new Api.BotCommand({ command: "d", description: "Download a hosted list" }),
    new Api.BotCommand({ command: "cancel", description: "Stop your transfers" }),
    new Api.BotCommand({ command: "stats", description: "View your queue" }),
    new Api.BotCommand({ command: "settings", description: "Previews and language" }),
    new Api.BotCommand({ command: "help", description: "How to send" }),
  ];
  const baseZH = [
    new Api.BotCommand({ command: "start", description: "打开主菜单" }),
    new Api.BotCommand({ command: "d", description: "下载列表" }),
    new Api.BotCommand({ command: "cancel", description: "取消传输" }),
    new Api.BotCommand({ command: "stats", description: "查看队列" }),
    new Api.BotCommand({ command: "settings", description: "预览和语言" }),
    new Api.BotCommand({ command: "help", description: "发送方法" }),
  ];

  for (const [langCode, commands] of [
    ["", baseEN],
    ["zh", baseZH],
  ]) {
    try {
      await bot.client.invoke(
        new Api.bots.SetBotCommands({
          scope: new Api.BotCommandScopeDefault(),
          langCode,
          commands,
        })
      );
    } catch (err) {
      console.warn(`WARN  Failed to register bot commands (${langCode}): ${err.message ?? err}`);
    }
  }

  if (!bot.admin) return;
  let adminPeer = null;
  try {
    const users = await bot.client.invoke(
      new Api.users.GetUsers({
        id: [new Api.InputUser({ userId: bot.admin, accessHash: 0n })],
      })
    );
    for (const u of users) {
      if (u instanceof Api.User && BigInt(u.id.toString()) === bot.admin) {
        adminPeer = new Api.InputPeerUser({ userId: u.id, accessHash: u.accessHash ?? 0n });
        break;
      }
    }
  } catch {
    return;
  }
  if (!adminPeer) return;

  const adminEN = [
    ...baseEN,
    new Api.BotCommand({ command: "s", description: "Post heading or send file" }),
    new Api.BotCommand({ command: "del", description: "Delete channel message range" }),
  ];
  const adminZH = [
    ...baseZH,
    new Api.BotCommand({ command: "s", description: "发送标题或文件" }),
    new Api.BotCommand({ command: "del", description: "批量删除频道消息" }),
  ];

  for (const [langCode, commands] of [
    ["", adminEN],
    ["zh", adminZH],
  ]) {
    try {
      await bot.client.invoke(
        new Api.bots.SetBotCommands({
          scope: new Api.BotCommandScopePeer({ peer: adminPeer }),
          langCode,
          commands,
        })
      );
    } catch (err) {
      console.warn(`WARN  Failed to register admin commands (${langCode}): ${err.message ?? err}`);
    }
  }
}
