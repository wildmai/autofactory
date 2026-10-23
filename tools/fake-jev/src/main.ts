// pnpm --filter @factory/fake-jev start [table.yaml]  → serves on FAKE_JEV_PORT (default 7399)
import { loadTable, startFakeJev } from './index';

const table = process.argv[2] ? loadTable(process.argv[2]) : { rules: [] };
const jev = await startFakeJev(table, Number(process.env.FAKE_JEV_PORT ?? 7399));
console.log(`fake Jev listening on ${jev.url}`);
