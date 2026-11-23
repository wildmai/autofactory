process.argv.splice(2, 0, 'claude');
await import('./src/fake.mjs');
