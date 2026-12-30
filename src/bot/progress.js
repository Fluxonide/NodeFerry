import { Api } from "telegram";
import { HTMLParser } from "telegram/extensions/html.js";
import { validURL } from "../transfer/download.js";
import { escapeHtml, extractSentMessageId } from "./helpers.js";
import { sendFailureReport } from "./failures.js";

/**
 * Truncate a title to at most 64 Unicode code points.
 * @param {string} s
 * @returns {string}
 */
export function shortTitle(s) {
  const chars = Array.from(s);
  if (chars.length > 64) {
    return chars.slice(0, 63).join("") + "…";
  }
  return s;
}

/**
 * Build progress bar track and percentage string.
 * @param {number} finished
 * @param {number} total
 * @returns {[string, string]}
 */
export function barParts(finished, total) {
  let percent = 0;
  if (total > 0) {
    percent = Math.floor((100 * Math.min(Math.max(finished, 0), total)) / total);
  }
  const width = 20;
  let filled = Math.floor((percent * width) / 100);
  if (finished > 0 && total > 0 && filled === 0) {
    filled = 1;
  }
  const track = "█".repeat(filled) + "░".repeat(width - filled);
  return [track, `${percent}%`];
}

/**
 * Build combined progress bar string.
 * @param {number} finished
 * @param {number} total
 * @returns {string}
 */
export function bar(finished, total) {
  const [track, pct] = barParts(finished, total);
  return `${track}  ${pct}`;
}

/**
 * Format byte count into B, KiB, MiB, or GiB.
 * @param {number} n
 * @returns {string}
 */
export function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} B`;
}

/**
 * Format duration in rounded seconds (e.g. "4s", "1m5s").
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h${m}m${s}s`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

/**
 * Format success/failure counts.
 * @param {{ tr: (en: string, zh: string) => string }} r
 * @param {number} done
 * @param {number} failed
 * @returns {string}
 */
export function counts(r, done, failed) {
  return r.zh ? `成功 ${done} · 失败 ${failed}` : `${done} successful · ${failed} failed`;
}

/**
 * Render a progress view snapshot into plain text and Telegram message entities.
 * @param {object} v
 * @param {{ tr: (en: string, zh: string) => string, zh: boolean }} r
 * @returns {{ plain: string, message: string, entities: any[] }}
 */
export function renderView(v, r) {
  const nlIdx = v.header.indexOf("\n");
  const heading = nlIdx === -1 ? v.header : v.header.slice(0, nlIdx);
  const subheading = nlIdx === -1 ? "" : v.header.slice(nlIdx + 1);

  let html = `<b>${escapeHtml(heading)}</b>`;
  if (nlIdx !== -1 && subheading !== "") {
    html += `\n<i>${escapeHtml(subheading)}</i>`;
  }

  if (v.summary) {
    html += "\n\n";
    const sIdx = v.summary.indexOf("\n");
    const first = sIdx === -1 ? v.summary : v.summary.slice(0, sIdx);
    const rest = sIdx === -1 ? "" : v.summary.slice(sIdx + 1);
    const sepIdx = first.indexOf("  ");
    const track = sepIdx === -1 ? "" : first.slice(0, sepIdx);
    const pct = sepIdx === -1 ? "" : first.slice(sepIdx + 2);
    if (sepIdx !== -1 && (track.includes("█") || track.includes("░"))) {
      html += `<code>${escapeHtml(track)}</code>  <b>${escapeHtml(pct)}</b>`;
      if (sIdx !== -1) {
        html += `\n${escapeHtml(rest)}`;
      }
    } else {
      html += escapeHtml(v.summary);
    }
    const [message, entities] = HTMLParser.parse(html);
    return { plain: message, message, entities };
  }

  if (v.total === 0) {
    html += `\n\n${escapeHtml(r.tr("Preparing…", "准备中…"))}`;
    const [message, entities] = HTMLParser.parse(html);
    return { plain: message, message, entities };
  }

  let phase = r.tr("↓ Downloading", "↓ 下载中");
  switch (v.phase) {
    case "waiting":
      phase = r.tr("Waiting to retry", "等待重试");
      break;
    case "↑":
      phase = r.tr("↑ Uploading", "↑ 上传中");
      break;
    case "mirror":
      phase = r.tr("→ Forwarding", "→ 转发中");
      break;
    case "preview":
      phase = r.tr("Preparing preview", "生成预览");
      break;
    case "original":
      phase = r.tr("↑ Sending original", "↑ 发送原件");
      break;
  }
  if (v.bytes > 0) {
    phase += ` · ${formatBytes(v.bytes)}`;
  }

  const fileNum = Math.min(v.finished + 1, v.total);
  let detail = r.zh
    ? `文件 ${fileNum}/${v.total} · ${phase}`
    : `File ${fileNum}/${v.total} · ${phase}`;
  if (v.retrying && v.phase !== "waiting") {
    detail = r.tr("Retry · ", "重试 · ") + detail;
  }

  let footer = r.zh ? `已完成 ${v.finished - v.failed}` : `${v.finished - v.failed} done`;
  if (v.failed > 0) {
    footer += r.zh ? ` · 失败 ${v.failed}` : ` · ${v.failed} failed`;
  }
  const elapsed = Date.now() - v.startMs;
  if (v.finished > 0) {
    const eta = (elapsed / v.finished) * (v.total - v.finished);
    const etaStr = formatDuration(eta);
    footer += r.zh ? ` · 剩余约 ${etaStr}` : ` · ~${etaStr} left`;
  } else {
    footer += ` · ${formatDuration(elapsed)}`;
  }

  const [track, pct] = barParts(v.finished, v.total);
  html += `\n\n<code>${escapeHtml(track)}</code>  <b>${escapeHtml(pct)}</b>\n${escapeHtml(detail)}\n${escapeHtml(footer)}`;
  const [message, entities] = HTMLParser.parse(html);
  return { plain: message, message, entities };
}

/**
 * Live-updating progress message controller for a single active transfer job.
 */
export class Progress {
  /**
   * @param {any} bot
   * @param {any} r
   * @param {AbortSignal} signal
   */
  constructor(bot, r, signal) {
    this.bot = bot;
    this.r = r;
    this.signal = signal;
    this.recovered = 0;
    this.failures = "";
    this.view = {
      header: "",
      source: "",
      phase: "",
      summary: "",
      startMs: Date.now(),
      retrying: false,
      total: 0,
      finished: 0,
      failed: 0,
      bytes: 0,
    };
    this.id = 0;
    this.last = "";
    this.closed = false;
    this.lastRefreshMs = 0;
    this._editing = false;
    this._editChain = Promise.resolve();

    bot.current = this;
    this._timer = setInterval(() => {
      if (!signal.aborted && !this.closed) {
        void this.render(false, 0);
      }
    }, 5000);
    this._timer.unref?.();

    this._onAbort = () => this.stopTimer();
    signal.addEventListener("abort", this._onAbort, { once: true });
  }

  stopTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.signal.removeEventListener("abort", this._onAbort);
  }

  /** @param {Partial<typeof this.view>} patch */
  set(patch) {
    this.view = { ...this.view, ...patch };
  }

  /**
   * Finalize the progress message and attach or send failure details.
   * @param {string} header
   * @param {string} summary
   */
  async finish(header, summary) {
    this.stopTimer();
    if (this.bot.current === this) {
      this.bot.current = null;
    }
    const source = this.view.source;
    if (this.signal.aborted) {
      header = this.r.tr("Cancelled", "已取消");
      summary = counts(this.r, this.view.finished - this.view.failed, this.view.failed);
    }
    if (this.recovered > 0) {
      summary += this.r.zh
        ? `\n自动重试成功 ${this.recovered} 个`
        : `\nRecovered ${this.recovered} via auto-retry`;
    }
    const details = this.failures;
    const overflow = details.length > 0 && header.length + summary.length + details.length > 3900;
    if (overflow) {
      summary +=
        "\n\n" +
        this.r.tr("Full failure report attached separately.", "完整失败报告见附件。");
    } else if (details !== "") {
      summary += "\n\n" + this.r.tr("Failed items", "失败项目") + details;
    }
    this.view = {
      ...this.view,
      header,
      summary,
      source,
    };
    await this.render(true, 0);
    if (overflow) {
      await sendFailureReport(this, details);
    }
  }

  /**
   * Send or edit the live progress message.
   * @param {boolean} final
   * @param {number} requestedId
   */
  render(final, requestedId) {
    if (requestedId !== 0 && this._editing) {
      return Promise.resolve();
    }
    const run = async () => {
      this._editing = true;
      try {
        if (this.closed || (requestedId !== 0 && requestedId !== this.id)) {
          return;
        }
        if (requestedId !== 0) {
          const now = Date.now();
          if (now - this.lastRefreshMs < 2000) {
            return;
          }
          this.lastRefreshMs = now;
        }
        this.closed = final;
        const v = { ...this.view };
        if (!v.header) return;

        const { plain, message, entities } = renderView(v, this.r);
        if (!final && plain === this.last) {
          return;
        }

        const buttons = [];
        if (validURL(v.source) && v.source.length < 1024) {
          buttons.push(new Api.KeyboardButtonUrl({ text: "↗\uFE0E", url: v.source }));
        }
        if (final) {
          buttons.push(
            new Api.KeyboardButtonCallback({
              text: this.r.tr("Transfers", "我的传输"),
              data: Buffer.from("open_stats"),
            })
          );
        } else {
          buttons.push(
            new Api.KeyboardButtonCallback({ text: "↻", data: Buffer.from("refresh") }),
            new Api.KeyboardButtonCallback({
              text: "✕",
              data: Buffer.from(`live:${this.r.msg}`),
            })
          );
        }

        const replyMarkup = new Api.ReplyInlineMarkup({
          rows: [new Api.KeyboardButtonRow({ buttons })],
        });

        if (this.signal.aborted && (this.id === 0 || !final)) {
          return;
        }

        try {
          if (this.id === 0) {
            const res = await this.bot.client.invoke(
              new Api.messages.SendMessage({
                peer: this.r.peer,
                message,
                entities,
                noWebpage: true,
                replyMarkup,
                randomId: BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
              })
            );
            this.id = extractSentMessageId(res);
          } else {
            await this.bot.client.invoke(
              new Api.messages.EditMessage({
                peer: this.r.peer,
                id: this.id,
                message,
                entities,
                noWebpage: true,
                replyMarkup,
              })
            );
          }
          this.last = plain;
        } catch (err) {
          if (err?.errorMessage !== "MESSAGE_NOT_MODIFIED") {
            console.warn(`WARN  Progress update failed: ${err?.errorMessage ?? err?.message ?? err}`);
          }
        }
      } finally {
        this._editing = false;
      }
    };

    this._editChain = this._editChain.then(run, run);
    return this._editChain;
  }
}
