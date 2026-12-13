const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "MODEL_TIMEOUT"]);

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "MODEL_ABORTED";
}

function isRetryableError(error) {
  if (!error || isAbortError(error)) return false;

  if (Number.isFinite(Number(error.status))) {
    return RETRYABLE_STATUSES.has(Number(error.status));
  }

  const codes = [error.code, error.cause?.code];
  if (codes.some((code) => RETRYABLE_CODES.has(code))) return true;

  return String(error.message || "").toLowerCase().includes("fetch failed");
}

function computeBackoffMs(attempt, opts = {}) {
  const retryAfterMs = Number(opts.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return retryAfterMs;

  const baseDelayMs = Math.max(0, Number(opts.baseDelayMs ?? 300));
  const maxDelayMs = Math.max(0, Number(opts.maxDelayMs ?? 4000));
  const retryOrdinal = Math.max(0, Number(attempt) - 1);
  return Math.min(maxDelayMs, baseDelayMs * (2 ** retryOrdinal));
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === "AbortError" && reason.code === "MODEL_ABORTED") return reason;
  const error = new Error(reason instanceof Error ? reason.message : "The operation was aborted.");
  error.name = "AbortError";
  error.code = "MODEL_ABORTED";
  if (reason !== undefined) error.cause = reason;
  return error;
}

function defaultSleep(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError(signal.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function abortableSleep(ms, sleepImpl, signal) {
  if (signal?.aborted) throw createAbortError(signal.reason);
  if (typeof sleepImpl !== "function") return defaultSleep(ms, { signal });

  let onAbort;
  const sleepPromise = Promise.resolve().then(() => sleepImpl(ms, { signal }));
  if (!signal) return sleepPromise;

  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([sleepPromise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function abortableCallback(callback, signal) {
  if (signal?.aborted) throw createAbortError(signal.reason);
  const callbackPromise = Promise.resolve().then(callback);
  if (!signal) return callbackPromise;

  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([callbackPromise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function withRetry(fn, {
  maxRetries = 2,
  baseDelayMs = 300,
  maxDelayMs = 4000,
  sleepImpl,
  signal,
  onRetry,
} = {}) {
  const retryLimit = Math.max(0, Number(maxRetries) || 0);
  let retryCount = 0;

  while (true) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    try {
      const value = await fn(retryCount + 1);
      if (signal?.aborted) throw createAbortError(signal.reason);
      return { value, retryCount };
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (retryCount >= retryLimit || !isRetryableError(error)) throw error;

      const nextAttempt = retryCount + 1;
      const delayMs = computeBackoffMs(nextAttempt, {
        baseDelayMs,
        maxDelayMs,
        retryAfterMs: error.retryAfterMs,
      });
      if (typeof onRetry === "function") {
        await abortableCallback(() => onRetry({ error, attempt: nextAttempt, retryCount: nextAttempt, delayMs }), signal);
      }
      if (signal?.aborted) throw createAbortError(signal.reason);
      await abortableSleep(delayMs, sleepImpl, signal);
      if (signal?.aborted) throw createAbortError(signal.reason);
      retryCount += 1;
    }
  }
}

module.exports = { isRetryableError, computeBackoffMs, withRetry };
