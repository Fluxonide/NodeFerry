import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Api } from "telegram";
import { Bot } from "../src/bot/bot.js";
import { handleMessage } from "../src/bot/commands.js";
import { Progress, bar } from "../src/bot/progress.js";
import { handleCallback, registerCommands } from "../src/bot/ui.js";
import { Queue } from "../src/queue/queue.js";
import { Store } from "../src/storage/sqlite.js";

test("menu, settings, queue cancellation, and live progress UI", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-ui-"));
  const db = Store.open(path.join(dir, "bot.sqlite"));

  let body = "";
  let markup = null;
  let answered = 0;

  const client = {
    async uploadFile({ file }) {
      return new Api.InputFile({
        id: 1n,
        parts: 1,
        name: file.name,
        md5Checksum: "",
      });
    },
    async invoke(req) {
      if (req instanceof Api.messages.SendMessage) {
        body = req.message;
        markup = req.replyMarkup;
        return { id: 81 };
      }
      if (req instanceof Api.messages.SendMedia) {
        assert.ok(req.media instanceof Api.InputMediaUploadedPhoto);
        body = req.message;
        markup = req.replyMarkup;
        return { id: 81 };
      }
      if (req instanceof Api.messages.EditMessage) {
        assert.equal(req.id, 81);
        body = req.message;
        markup = req.replyMarkup;
        return { id: 81 };
      }
      if (req instanceof Api.messages.SetBotCallbackAnswer) {
        answered++;
        return true;
      }
      throw new Error(`unexpected RPC ${req.constructor.name}`);
    },
  };

  const bot = new Bot({
    admin: 42n,
    allowed: new Set(),
    db,
    queue: new Queue(),
    client,
  });

  const peer = new Api.PeerUser({ userId: 42n });
  process.env.BOT_VERSION = "v1.0.0-rc.1";

  try {
    await handleMessage(bot, { peerId: peer, id: 1, message: "/start" }, new Map());
    assert.ok(body.includes("v1.0.0-rc.1"));
    assert.ok(!body.includes("Ready"));

    const click = async (action) => {
      for (const row of markup.rows) {
        for (const key of row.buttons) {
          if (key instanceof Api.KeyboardButtonCallback && Buffer.from(key.data).toString("utf8") === action) {
            await handleCallback(
              bot,
              new Api.UpdateBotCallbackQuery({
                queryId: 1n,
                userId: 42n,
                peer,
                msgId: 81,
                chatInstance: 1n,
                data: key.data,
              }),
              new Map()
            );
            return;
          }
        }
      }
      assert.fail(`button ${action} missing from ${body}`);
    };

    await click("help");
    assert.ok(body.includes("/s Title"));
    await click("home");
    await click("settings");
    await click("off");
    await click("zh");
    assert.ok(body.includes("设置"));
    await click("en");
    await click("home");

    bot.queue.add(42n, async () => {});
    bot.queue.add(43n, async () => {});
    await click("stats");
    await click("confirm");
    assert.equal(bot.queue.snapshot(42n).pending, 1);

    await click("stop");
    assert.equal(bot.queue.snapshot(42n).pending, 0);
    assert.equal(bot.queue.snapshot(43n).pending, 1);
    assert.equal(answered, 10);

    const req = bot.makeRequest({
      peer: new Api.InputPeerUser({ userId: 42n, accessHash: 0n }),
      userId: 42n,
      msg: 55,
    });
    const url = "https://example.org/list";
    const ctrl = new AbortController();
    const p = new Progress(bot, req, ctrl.signal);
    p.set({
      header: "Batch 1/12\nTitle",
      source: url,
      startMs: Date.now(),
      total: 42,
      finished: 3,
    });
    await p.render(false, 0);

    const buttons = markup.rows[0].buttons;
    assert.equal(buttons[0].url, url);
    assert.ok(!body.includes(url));
    assert.ok(body.includes("7%"));
    assert.equal(Buffer.from(buttons[2].data).toString("utf8"), "live:55");

    p.set({ finished: 4, phase: "↑" });
    await click("refresh");
    assert.ok(body.includes("9%"));
    assert.ok(body.includes("Uploading"));

    // Cooldown prevents immediate second refresh
    p.set({ finished: 5 });
    await click("refresh");
    assert.ok(!body.includes("11%"));

    await p.finish("Batch 1/12", bar(42, 42));
    assert.ok(body.includes("100%"));
    await click("open_stats");
  } finally {
    delete process.env.BOT_VERSION;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("registerCommands sets default and admin scoped commands", async () => {
  const sets = [];
  const bot = {
    admin: 42n,
    client: {
      async invoke(req) {
        if (req instanceof Api.bots.SetBotCommands) {
          sets.push(req);
          return true;
        }
        if (req instanceof Api.users.GetUsers) {
          return [new Api.User({ id: 42n, accessHash: 99n })];
        }
        throw new Error(`unexpected ${req.constructor.name}`);
      },
    },
  };
  await registerCommands(bot);
  assert.equal(sets.length, 4);
  assert.ok(sets[0].scope instanceof Api.BotCommandScopeDefault);
  assert.equal(sets[0].commands.length, 6);
  assert.ok(sets[2].scope instanceof Api.BotCommandScopePeer);
  assert.equal(sets[2].commands.length, 8);
});
