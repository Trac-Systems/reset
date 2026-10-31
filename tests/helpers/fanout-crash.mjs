import { fakeNetwork } from './fanout.mjs';
const f = fakeNetwork(null, { journalPath: process.argv[2], answer: async () => process.exit(73) });
await f.fanout.send(JSON.parse(process.argv[3]));
