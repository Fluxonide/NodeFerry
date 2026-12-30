import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Api } from "telegram";
import { FloodWaitError, SlowModeWaitError } from "telegram/errors/index.js";
import { loadConfig } from "../src/config/config.js";
import { Queue } from "../src/queue/queue.js";
import { Limiter, RPC_GROUP, groupFor } from "../src/ratelimit/limits.js";
import { Store } from "../src/storage/sqlite.js";

test("config loads valid env and rejects invalid values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-cfg-"));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    "API_ID=12345\nAPI_HASH=abc\nBOT_TOKEN=99:tok\nADMIN_ID=42\nLOG_CHANNEL_ID=-100987654\nALLOWED_USERS=10, 20\nPORT=10000\n"
  );
  const saved = { ...process.env };
  try {
    delete process.env.API_ID;
    delete process.env.API_HASH;
    delete process.env.BOT_TOKEN;
    delete process.env.ADMIN_ID;
    delete process.env.LOG_CHANNEL_ID;
    delete process.env.ALLOWED_USERS;
    delete process.env.PORT;
    const cfg = loadConfig(envPath);
    assert.equal(cfg.apiId, 12345);
    assert.equal(cfg.hash, "abc");
    assert.equal(cfg.token, "99:tok");
    assert.equal(cfg.admin, 42n);
    assert.equal(cfg.channelId, 987654n);
    assert.deepEqual([...cfg.allowed], [10n, 20n]);
    assert.equal(cfg.port, "10000");
  } finally {
    process.env = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite store persists preferences and upload counts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nf-db-"));
  const store = Store.open(path.join(dir, "bot.sqlite"));
  try {
    let u = store.preferences(42, "");
    assert.deepEqual(u, { total: 0, preview: true, language: "en" });

    u = store.preferences(42, "off");
    assert.equal(u.preview, false);

    u = store.preferences(42, "zh");
    assert.equal(u.language, "zh");

    store.recordUpload(42);
    store.recordUpload(42);
    u = store.preferences(42, "");
    assert.equal(u.total, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queue runs FIFO, enforces 32 cap, and stops per-user", async () => {
  const q = new Queue();
  const order = [];
  const ctrl = new AbortController();

  for (let i = 0; i < 32; i++) {
    assert.equal(
      q.add(1n, async () => {
        order.push(i);
      }),
      true
    );
  }
  assert.equal(
    q.add(1n, async () => {}),
    false
  );
  assert.deepEqual(q.snapshot(1n), { active: false, pending: 32 });

  q.stop(1n);
  assert.deepEqual(q.snapshot(1n), { active: false, pending: 0 });

  q.add(10n, async () => {
    order.push("a");
  });
  q.add(20n, async () => {
    order.push("b");
    ctrl.abort();
  });

  await q.run(ctrl.signal);
  assert.deepEqual(order, ["a", "b"]);
});

test("ratelimit groups RPCs and handles flood/slowmode backoff", () => {
  const chPeer = new Api.InputPeerChannel({ channelId: 1n, accessHash: 2n });
  const userPeer = new Api.InputPeerUser({ userId: 3n, accessHash: 4n });

  assert.equal(groupFor(new Api.messages.SendMessage({ peer: chPeer, message: "hi", randomId: 1n })), RPC_GROUP.CHANNEL_POSTS);
  assert.equal(groupFor(new Api.messages.SendMessage({ peer: userPeer, message: "hi", randomId: 1n })), RPC_GROUP.PRIVATE_MESSAGES);
  assert.equal(groupFor(new Api.messages.SetBotCallbackAnswer({ queryId: 1n })), RPC_GROUP.CALLBACKS);
  assert.equal(groupFor(new Api.upload.SaveFilePart({ fileId: 1n, filePart: 0, bytes: Buffer.alloc(1) })), RPC_GROUP.FILE_PARTS);

  const limiter = new Limiter();
  assert.equal(limiter.backoff(RPC_GROUP.CHANNEL_POSTS, new FloodWaitError({ seconds: 2 })), true);
  assert.ok(limiter.until > Date.now());
  assert.equal(limiter.backoff(RPC_GROUP.CHANNEL_POSTS, new SlowModeWaitError({ seconds: 3 })), true);
  assert.ok(limiter.next[RPC_GROUP.CHANNEL_POSTS] > Date.now());
  assert.equal(limiter.backoff(RPC_GROUP.OTHER, new Error("other")), false);
});
