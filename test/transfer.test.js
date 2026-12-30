import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import test from "node:test";
import { commandItems, parseList } from "../src/transfer/batches.js";
import {
  FILE_LIMIT,
  TooLargeError,
  checkAddress,
  createTempFile,
  fetchProgress,
} from "../src/transfer/download.js";
import { generatePreview, isImageFile } from "../src/transfer/preview.js";
import { truncateCaption } from "../src/transfer/upload.js";

test("checkAddress rejects non-public IPs and accepts public IPs", () => {
  for (const addr of [
    "127.0.0.1:80",
    "[::1]:80",
    "[::ffff:10.2.3.4]:80",
    "169.254.169.254:80",
    "100.100.100.200:80",
    "192.168.1.1:443",
    "[fd00::1]:443",
  ]) {
    assert.throws(() => checkAddress(addr), /non-public destination/);
  }
  assert.doesNotThrow(() => checkAddress("1.1.1.1:443"));
});

test("fetchProgress enforces limits, unlinks temp file, and parses Content-Disposition", async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader("Content-Disposition", 'attachment; filename="../../test.jpg"');
    res.end("12345");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const url = `http://127.0.0.1:${addr.port}`;

  const tempFile = await createTempFile();
  try {
    assert.equal(fs.existsSync(tempFile.path), false);
    await assert.rejects(
      () => fetchProgress(undefined, url, tempFile, 4, null, { allowPrivate: true }),
      TooLargeError
    );
    const name = await fetchProgress(undefined, url, tempFile, 5, null, { allowPrivate: true });
    assert.equal(name, "test.jpg");
    const data = await tempFile.readAll();
    assert.equal(data.toString("utf8"), "12345");
  } finally {
    await tempFile.close();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("batches parse commands, lists, and truncate UTF-16 captions", async () => {
  const items = await commandItems({}, undefined, "/send https://example.org/a hi\nthere");
  assert.equal(items.length, 1);
  assert.equal(items[0].caption, "hi\nthere");

  assert.throws(() => parseList("https://example.org\nfile:///etc/test"), /invalid input/);

  const parsed = parseList("https://one.test\nhttps://two.test");
  assert.equal(parsed.length, 2);

  const longEmoji = "😀".repeat(700);
  assert.ok(truncateCaption(longEmoji).length <= 1024);
});

test("preview generates compressed JPEG via libvips", async (t) => {
  const hasVips = spawnSync("which", ["vips"]).status === 0;
  if (!hasVips) {
    t.skip("vips binary not installed");
    return;
  }

  // Generate a valid 2400x1600 JPEG using vips itself into a temp file
  const tempFile = await createTempFile();
  try {
    const gen = spawnSync(
      "vips",
      ["gaussnoise", "/proc/self/fd/4", "2400", "1600"],
      { stdio: ["ignore", "pipe", "pipe", "ignore", tempFile.fd] }
    );
    // Fallback: write a tiny valid JPEG or use vips black + copy
    const jpgGen = spawnSync(
      "vips",
      ["black", ".jpg", "2400", "1600"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    assert.equal(jpgGen.status, 0, jpgGen.stderr?.toString());
    await tempFile.truncate();
    await tempFile.write(jpgGen.stdout, 0, jpgGen.stdout.length, 0);

    assert.equal(await isImageFile(tempFile), true);
    for (const size of [1280, 1024]) {
      const data = await generatePreview(undefined, tempFile, size);
      assert.equal(data[0], 0xff);
      assert.equal(data[1], 0xd8);
      assert.ok(data.length <= 1_000_000);
    }
    void gen;
    void FILE_LIMIT;
  } finally {
    await tempFile.close();
  }
});
