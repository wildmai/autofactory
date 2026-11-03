// Runtime settings, read from the environment once at startup.

const DEFAULT_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 5000;

function intFrom(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

/** Reads TEXTKIT_RETRIES and TEXTKIT_TIMEOUT_MS from `env`. */
export function loadConfig(env = process.env) {
  return {
    retries: intFrom(env, 'TEXTKIT_RETRIES', DEFAULT_RETRIES),
    timeoutMs: intFrom(env, 'TEXTKIT_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
  };
}
