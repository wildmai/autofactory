/** GitHub logins may appear in tool output without ever being passed in the agent's environment. */
export function redactText(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join('***');
  return out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
}

/** Replaces secret values and long inline blobs in argv before it is stored in runs.argv. */
export function redactArgv(argv: string[], secrets: string[]): string[] {
  return argv.map((a) => {
    const out = redactText(a, secrets);
    return out.length > 500 ? `${out.slice(0, 120)}…[${out.length} chars]` : out;
  });
}

/** Env values worth redacting: anything whose name looks like a credential. */
export function secretValues(env: Record<string, string>): string[] {
  return Object.entries(env)
    .filter(([k]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(k))
    .map(([, v]) => v);
}
