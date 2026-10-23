/** Replaces secret values and long inline blobs in argv before it is stored in runs.argv. */
export function redactArgv(argv: string[], secrets: string[]): string[] {
  const values = secrets.filter((s) => s.length >= 6);
  return argv.map((a) => {
    let out = a;
    for (const s of values) out = out.split(s).join('***');
    return out.length > 500 ? `${out.slice(0, 120)}…[${out.length} chars]` : out;
  });
}

/** Env values worth redacting: anything whose name looks like a credential. */
export function secretValues(env: Record<string, string>): string[] {
  return Object.entries(env)
    .filter(([k]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(k))
    .map(([, v]) => v);
}
