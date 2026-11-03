import { loadConfig } from './config.js';

/** Calls `fn` until it succeeds, at most 1 + retries times (retries from loadConfig). */
export async function withRetry(fn, { retries = loadConfig().retries } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}
