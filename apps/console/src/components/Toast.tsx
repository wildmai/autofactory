import { useEffect, useState } from 'react';

type Toast = { text: string; error: boolean };
const listeners = new Set<(t: Toast) => void>();

/** Short confirmation or error after an action. */
export function toast(text: string, error = false): void {
  for (const l of listeners) l({ text, error });
}

export function Toaster() {
  const [t, setT] = useState<Toast | null>(null);
  useEffect(() => {
    const l = (x: Toast) => setT(x);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  useEffect(() => {
    if (!t) return;
    const h = setTimeout(() => setT(null), 4000);
    return () => clearTimeout(h);
  }, [t]);
  return t ? <output className={`toast${t.error ? ' error' : ''}`}>{t.text}</output> : null;
}

/** Runs an action, toasting its result. */
export async function act(label: string, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    toast(label);
    return true;
  } catch (err) {
    toast((err as Error).message, true);
    return false;
  }
}
