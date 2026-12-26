export class ReadbackController {
  #limit;
  #timeoutMs;
  #active = 0;
  #queue = [];
  #inFlight = new Map();

  constructor({ limit = 8, timeoutMs = 1000 } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be positive');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be positive');
    this.#limit = limit;
    this.#timeoutMs = timeoutMs;
  }

  get active() {
    return this.#active;
  }

  get queued() {
    return this.#queue.length;
  }

  async read(effectKey, performReadback) {
    if (!effectKey) return { status: 'unresolved', reason: 'missing-effect-key', retryAllowed: false };
    const existing = this.#inFlight.get(effectKey);
    if (existing) {
      return this.#awaitWithTimeout(existing.execution, existing.controller);
    }

    const abortController = new AbortController();
    // Register in-flight entry BEFORE invoking performReadback (even synchronously)
    // so synchronous throws clean up properly and synchronous reentrancy deduplicates.
    let resolveExecution;
    const execution = new Promise((resolve) => {
      resolveExecution = resolve;
    });
    const entry = { execution, controller: abortController };
    this.#inFlight.set(effectKey, entry);

    this.#withPermit(async () => {
      try {
        // Do not launch an already-timed-out queued read-back, while still cleaning up #inFlight in finally.
        if (abortController.signal.aborted) {
          return { status: 'unresolved', reason: 'timeout', retryAllowed: false };
        }
        const value = await Promise.resolve().then(() =>
          performReadback(effectKey, { signal: abortController.signal }),
        );
        if (value?.committed === true) return { status: 'committed', retryAllowed: false, value };
        if (value?.committed === false) return { status: 'not-committed', retryAllowed: true, value };
        return { status: 'unresolved', reason: 'ambiguous', retryAllowed: false, value };
      } catch (error) {
        return {
          status: 'unresolved',
          reason: error?.name === 'AbortError' ? 'timeout' : 'unavailable',
          retryAllowed: false,
        };
      } finally {
        if (this.#inFlight.get(effectKey) === entry) {
          this.#inFlight.delete(effectKey);
        }
      }
    }).then(resolveExecution);

    return this.#awaitWithTimeout(execution, abortController);
  }

  async #awaitWithTimeout(execution, abortController) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        abortController.abort();
        resolve({ status: 'unresolved', reason: 'timeout', retryAllowed: false });
      }, this.#timeoutMs);
    });
    try {
      return await Promise.race([execution, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #withPermit(task) {
    if (this.#active >= this.#limit) {
      await new Promise((resolve) => this.#queue.push(resolve));
    }
    this.#active += 1;
    try {
      return await task();
    } finally {
      this.#active -= 1;
      this.#queue.shift()?.();
    }
  }
}
