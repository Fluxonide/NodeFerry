import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { loadConfig } from "../config/config.js";
import { Queue } from "../queue/queue.js";
import { Limiter } from "../ratelimit/limits.js";
import { Store } from "../storage/sqlite.js";
import { TransferService } from "../transfer/upload.js";
import { handleMessage } from "./commands.js";
import { handleCallback, registerCommands } from "./ui.js";

const SESSION_PATH = path.join("data", "node-session.txt");

/**
 * Bot coordinator wiring Telegram MTProto client, rate limiter, SQLite store, and transfer queue.
 */
export class Bot {
  /**
   * @param {{ admin: bigint, allowed: Set<bigint>, db: Store, queue: Queue, client?: any, channel?: any, files?: any }} opts
   */
  constructor({ admin, allowed, db, queue, client = null, channel = null, files = null }) {
    this.admin = admin;
    this.allowed = allowed;
    this.db = db;
    this.queue = queue;
    this.client = client;
    this.channel = channel;
    this.files = files;
    this.limits = new Limiter();
    this.current = null;
  }

  makeRequest(fields) {
    return {
      peer: fields.peer,
      userId: fields.userId,
      msg: fields.msg ?? 0,
      text: fields.text ?? "",
      list: fields.list ?? null,
      mirror: fields.mirror ?? false,
      preview: fields.preview ?? true,
      zh: fields.zh ?? false,
      tr(en, zh) {
        return this.zh ? zh : en;
      },
    };
  }

  async sendText(peer, message) {
    return this.client.invoke(
      new Api.messages.SendMessage({
        peer,
        message,
        randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
      })
    );
  }
}

/**
 * Start the bot, connect to Telegram, start optional health server, and run the transfer queue.
 */
export async function run() {
  const cfg = loadConfig();
  fs.mkdirSync("data", { recursive: true, mode: 0o700 });
  const db = Store.open();
  const queue = new Queue();
  const bot = new Bot({ admin: cfg.admin, allowed: cfg.allowed, db, queue });

  const sessionStr = fs.existsSync(SESSION_PATH) ? fs.readFileSync(SESSION_PATH, "utf8").trim() : "";
  const session = new StringSession(sessionStr);
  const client = new TelegramClient(session, cfg.apiId, cfg.hash, {
    connectionRetries: 5,
  });
  client.setLogLevel("warn");

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // Wrap client.invoke with shared MTProto rate limiter.
  const rawInvoke = client.invoke.bind(client);
  client.invoke = bot.limits.wrap(rawInvoke, () => controller.signal);
  bot.client = client;

  let ready = false;
  let healthServer = null;
  if (cfg.port) {
    healthServer = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0];
      if (urlPath !== "/" && urlPath !== "/health") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (ready) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok\n");
      } else {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("starting\n");
      }
    });
    healthServer.requestTimeout = 5000;
    healthServer.listen(Number(cfg.port), () => {
      console.info(`INFO  Health check · /health · port ${cfg.port}`);
    });
    healthServer.on("error", (err) => {
      console.error(`ERROR Health server · ${err.message}`);
      controller.abort();
    });
  }

  try {
    await client.start({
      botAuthToken: cfg.token,
    });

    const savedSession = client.session.save();
    if (savedSession && savedSession !== sessionStr) {
      fs.writeFileSync(SESSION_PATH, savedSession, { mode: 0o600 });
    }

    const me = await client.getMe();
    if (!me?.bot || !cfg.token.startsWith(`${me.id}:`)) {
      throw new Error("stored session belongs to another account");
    }

    const result = await client.invoke(
      new Api.channels.GetChannels({
        id: [new Api.InputChannel({ channelId: cfg.channelId, accessHash: 0n })],
      })
    );
    for (const chat of result.chats ?? []) {
      if (chat instanceof Api.Channel && BigInt(chat.id.toString()) === cfg.channelId) {
        bot.channel = new Api.InputPeerChannel({
          channelId: chat.id,
          accessHash: chat.accessHash ?? 0n,
        });
      }
    }
    if (!bot.channel) {
      throw new Error("channel unavailable");
    }

    bot.files = new TransferService({
      client,
      channel: bot.channel,
      replyDelayMs: 3000,
    });

    await registerCommands(bot);

    client.addEventHandler(async (update) => {
      if (!ready) return;
      try {
        if (update instanceof Api.UpdateNewMessage && update.message instanceof Api.Message) {
          await handleMessage(bot, update.message, update._entities);
        } else if (update instanceof Api.UpdateBotCallbackQuery) {
          await handleCallback(bot, update, update._entities);
        }
      } catch (err) {
        console.error(`ERROR Update handler · ${err.message ?? err}`);
      }
    });

    ready = true;
    console.info("INFO  Bot ready · Telegram connected");
    await queue.run(controller.signal);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    healthServer?.close();
    await client.disconnect().catch(() => {});
    db.close();
  }
}
