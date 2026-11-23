process.argv.splice(2, 0, 'codex');
await import('./src/fake.mjs');
