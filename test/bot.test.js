import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Api } from "telegram";
import { Bot } from "../src/bot/bot.js";
import { blocks, deleteIDs, handleMessage } from "../src/bot/commands.js";
import { Queue } from "../src/queue/queue.js";
import { Store } from "../src/storage/sqlite.js";
import { commandItems } from "../src/transfer/batches.js";
import { TransferService } from "../src/transfer/upload.js";

test("deleteIDs validates channel, order, and 100-message cap", () => {
  assert.deepEqual(deleteIDs("https://t.me/c/42/8 https://t.me/c/42/10", 42n), [8, 9, 10]);
  for (const bad of [
    "https://t.me/c/41/8 https://t.me/c/42/10",
    "https://t.me/c/42/8 https://t.me/c/42/108",
    "https://t.me/c/42/10 https://t.me/c/42/8",
  ]) {
    assert.equal(deleteIDs(bad, 42n), null);
  }
});

test("blocks splits multi-line /send commands", async () => {
  const parts = blocks({
    mirror: false,
    list: null,
    text: "/send https://one.test title\nsecond line\n/send https://two.test more",
  });
  const items = [];
  for (const p of parts) {
    items.push(...(await commandItems({}, undefined, p.text)));
  }
  assert.equal(items.length, 2);
  assert.equal(items[0].caption, "title\nsecond line");
  assert.equal(items[1].caption, "more");
});

test("paired batches execute headings, lists, previews, auto-retry, and combined summary", async (t) => {
  const jpgGen = spawnSync("vips", ["black", ".jpg", "2400", "1600"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (jpgGen.status !== 0) {
    t.skip("vips binary not available");
    return;
  }
  const original = jpgGen.stdout;

  let step = 0;
  let timedOut = false;
  const srv = http.createServer((req, res) => {
    if (req.url === "/after-retry") {
      assert.equal(step, 15, "next file requested before retry completed");
      res.end(original);
      return;
    }
    const n = step++;
    if (n % 3 === 1) {
      assert.equal(req.url, `/list/${Math.floor(n / 3)}`);
      let body = `List:\nhttp://${req.headers.host}/file/${Math.floor(n / 3)}`;
      if (Math.floor(n / 3) === 4) {
        body += `\nhttp://${req.headers.host}/after-retry`;
      }
      res.end(body);
      return;
    }
    if (n % 3 === 2) {
      assert.equal(req.url, `/file/${Math.floor(n / 3)}`);
      if (Math.floor(n / 3) === 4 && !timedOut) {
        timedOut = true;
        step--;
        res.writeHead(408);
        res.end();
        return;
      }
      if (Math.floor(n / 3) === 3) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.end(original);
      return;
    }
    assert.fail("list requested before heading");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-batch-"));
  const db = Store.open(path.join(dir, "bot.sqlite"));

  let summary = "";
  let photos = 0;
  let docs = 0;
  let privateMessages = 0;
  const uploads = new Map();
  let nextId = 1n;

  const client = {
    async uploadFile({ file }) {
      const id = nextId++;
      const buf = file.buffer ?? fs.readFileSync(file.path);
      uploads.set(id, buf);
      return new Api.InputFile({ id, parts: 1, name: file.name, md5Checksum: "" });
    },
    async invoke(req) {
      if (req instanceof Api.messages.SendMessage) {
        if (req.peer instanceof Api.InputPeerUser) {
          privateMessages++;
        } else if (req.peer instanceof Api.InputPeerChannel) {
          const n = step++;
          assert.equal(n % 3, 0);
          assert.equal(req.noWebpage, true);
          const idx = Math.floor(n / 3);
          assert.equal(req.message, `#one #two Title ${idx} & more\n\nSource`);
          const bold = req.entities.some((e) => e instanceof Api.MessageEntityBold && e.offset === 10);
          const underline = req.entities.some((e) => e instanceof Api.MessageEntityUnderline && e.offset === 10);
          const link = req.entities.some(
            (e) => e instanceof Api.MessageEntityTextUrl && e.url === `https://example.org/${idx}?a=1&b=2#post`
          );
          assert.ok(bold && underline && link);
        }
        return { id: 1 };
      }
      if (req instanceof Api.messages.SendMedia) {
        if (req.media instanceof Api.InputMediaUploadedPhoto) {
          photos++;
          const data = uploads.get(req.media.file.id);
          assert.ok(data && data[0] === 0xff && data[1] === 0xd8);
          assert.ok(req.message.startsWith(`Source: ${baseUrl}`));
        } else if (req.media instanceof Api.InputMediaUploadedDocument) {
          docs++;
          const data = uploads.get(req.media.file.id);
          assert.deepEqual(data, original);
          assert.equal(req.replyTo?.replyToMsgId, 1);
          assert.equal(req.media.forceFile, true);
          assert.equal(docs, photos);
        }
        return { id: 1 };
      }
      if (req instanceof Api.messages.EditMessage) {
        summary = req.message;
        return { id: 1 };
      }
      throw new Error(`unexpected RPC ${req.constructor.name}`);
    },
  };

  const channel = new Api.InputPeerChannel({ channelId: 123n, accessHash: 0n });
  const bot = new Bot({
    admin: 42n,
    allowed: new Set(),
    db,
    queue: new Queue(),
    client,
    channel,
    files: new TransferService({
      client,
      channel,
      replyDelayMs: 0,
      httpOpts: { allowPrivate: true },
    }),
  });

  let text = "";
  for (let i = 0; i < 12; i++) {
    text += `/s #one #two Title ${i} & more\n\n<a href="https://example.org/${i}?a=1&b=2#post">Source</a>\n/d ${baseUrl}/list/${i}\n`;
  }

  try {
    await handleMessage(bot, { peerId: new Api.PeerUser({ userId: 42n }), id: 1, message: text }, new Map());
    assert.equal(bot.queue.snapshot(42n).pending, 1);

    const ctrl = new AbortController();
    bot.queue.add(42n, async () => {
      ctrl.abort();
    });
    await bot.queue.run(ctrl.signal);

    assert.equal(privateMessages, 1);
    for (const detail of [
      "Recovered 1 via auto-retry",
      "Batch 4/12 · file 1/1",
      "HTTP 404",
      `${baseUrl}/file/3`,
      "All 12 batches complete",
      "12 successful · 1 failed",
    ]) {
      assert.ok(summary.includes(detail), `missing ${detail} in:\n${summary}`);
    }
    assert.equal(step, 36);
    assert.equal(photos, 12);
    assert.equal(docs, 12);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => srv.close(resolve));
  }
});
