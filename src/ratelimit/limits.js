import { Api } from "telegram";
import { FloodWaitError, SlowModeWaitError } from "telegram/errors/index.js";

export const RPC_GROUP = {
  OTHER: 0,
  CHANNEL_POSTS: 1,
  PRIVATE_MESSAGES: 2,
  CALLBACKS: 3,
  FILE_PARTS: 4,
};

const SPACING_MS = [
  0,     // OTHER
  3000,  // CHANNEL_POSTS
  1100,  // PRIVATE_MESSAGES
  150,   // CALLBACKS
  50,    // FILE_PARTS
];

const SCOPE_NAMES = [
  "other requests",
  "channel posts",
  "private messages",
  "callbacks",
  "file transfers",
];

/**
 * Sleep for ms, rejecting immediately if signal aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function pause(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Determine the rate-limit group for a Telegram MTProto request.
 * @param {unknown} req
 * @returns {number}
 */
export function groupFor(req) {
  let peer;
  if (req instanceof Api.messages.SendMedia || req instanceof Api.messages.SendMessage || req instanceof Api.messages.EditMessage) {
    peer = req.peer;
  } else if (req instanceof Api.messages.ForwardMessages) {
    peer = req.toPeer;
  } else if (req instanceof Api.channels.DeleteMessages) {
    return RPC_GROUP.CHANNEL_POSTS;
  } else if (req instanceof Api.messages.SetBotCallbackAnswer) {
    return RPC_GROUP.CALLBACKS;
  } else if (
    req instanceof Api.upload.GetFile ||
    req instanceof Api.upload.SaveFilePart ||
    req instanceof Api.upload.SaveBigFilePart
  ) {
    return RPC_GROUP.FILE_PARTS;
  } else {
    return RPC_GROUP.OTHER;
  }

  if (peer instanceof Api.InputPeerChannel || peer instanceof Api.InputChannel) {
    return RPC_GROUP.CHANNEL_POSTS;
  }
  return RPC_GROUP.PRIVATE_MESSAGES;
}

/**
 * Shared MTProto rate limiter enforcing local pacing and server flood/slowmode waits.
 */
export class Limiter {
  constructor() {
    this.until = 0;
    this.next = [0, 0, 0, 0, 0];
  }

  /**
   * Wait until a request in group g can be sent.
   * @param {number} g
   * @param {AbortSignal} [signal]
   */
  async acquire(g, signal) {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Aborted");
      }
      const now = Date.now();
      const ready = Math.max(this.next[g], this.until);
      if (ready <= now) {
        this.next[g] = now + SPACING_MS[g];
        return;
      }
      await pause(ready - now, signal);
    }
  }

  /**
   * Record a server-provided flood or slow-mode wait. Returns true if the error was a wait.
   * @param {number} g
   * @param {any} err
   * @returns {boolean}
   */
  backoff(g, err) {
    let waitSec = 0;
    let global = false;
    if (err instanceof FloodWaitError || err?.errorMessage === "FLOOD_WAIT") {
      waitSec = Number(err.seconds ?? 0);
      global = true;
    } else if (err instanceof SlowModeWaitError || err?.errorMessage === "SLOWMODE_WAIT") {
      waitSec = Number(err.seconds ?? 0);
      global = false;
    } else {
      return false;
    }
    const waitMs = (waitSec + 1) * 1000;
    const deadline = Date.now() + waitMs;
    if (global) {
      if (deadline > this.until) this.until = deadline;
    } else if (deadline > this.next[g]) {
      this.next[g] = deadline;
    }
    const scope = global ? "all requests" : SCOPE_NAMES[g];
    console.warn(`WARN  Telegram rate limit · pausing ${scope} for ${waitSec + 1}s`);
    return true;
  }

  /**
   * Wrap an invoke function with rate limiting and automatic flood/slowmode retry.
   * @param {(req: any, ...args: any[]) => Promise<any>} invokeFn
   * @param {() => AbortSignal | undefined} [getSignal]
   */
  wrap(invokeFn, getSignal) {
    return async (req, ...args) => {
      const g = groupFor(req);
      for (;;) {
        const signal = getSignal?.();
        await this.acquire(g, signal);
        try {
          return await invokeFn(req, ...args);
        } catch (err) {
          if (!this.backoff(g, err)) {
            throw err;
          }
        }
      }
    };
  }
}
