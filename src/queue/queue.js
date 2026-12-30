/**
 * Single-worker FIFO transfer queue with a 32-job pending cap and per-user cancellation.
 */
export class Queue {
  constructor() {
    /** @type {Array<{ user: bigint, run: (signal: AbortSignal) => Promise<void> }>} */
    this.pending = [];
    /** @type {bigint | null} */
    this.active = null;
    /** @type {AbortController | null} */
    this.cancel = null;
    /** @type {(() => void) | null} */
    this._wake = null;
  }

  /**
   * Enqueue a job for the given user. Returns false if the queue already has 32 pending jobs.
   * @param {bigint} user
   * @param {(signal: AbortSignal) => Promise<void>} run
   * @returns {boolean}
   */
  add(user, run) {
    if (this.pending.length >= 32) {
      return false;
    }
    this.pending.push({ user, run });
    if (this._wake) {
      const wake = this._wake;
      this._wake = null;
      wake();
    }
    return true;
  }

  /**
   * Cancel the active job (if owned by user) and drop all pending jobs for user.
   * @param {bigint} user
   */
  stop(user) {
    if (this.active === user && this.cancel) {
      this.cancel.abort();
    }
    this.pending = this.pending.filter((job) => job.user !== user);
  }

  /**
   * Return whether user has an active job and how many pending jobs belong to user.
   * @param {bigint} user
   * @returns {{ active: boolean, pending: number }}
   */
  snapshot(user) {
    let pending = 0;
    for (const job of this.pending) {
      if (job.user === user) pending++;
    }
    return { active: this.active === user, pending };
  }

  /**
   * Run queued jobs sequentially until signal is aborted.
   * @param {AbortSignal} signal
   */
  async run(signal) {
    const onAbort = () => {
      if (this.cancel) this.cancel.abort();
      if (this._wake) {
        const wake = this._wake;
        this._wake = null;
        wake();
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal.aborted) {
        if (this.pending.length === 0) {
          await new Promise((resolve) => {
            this._wake = resolve;
          });
          continue;
        }
        const job = this.pending.shift();
        const controller = new AbortController();
        this.active = job.user;
        this.cancel = controller;
        try {
          await job.run(controller.signal);
        } finally {
          controller.abort();
          this.active = null;
          this.cancel = null;
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
