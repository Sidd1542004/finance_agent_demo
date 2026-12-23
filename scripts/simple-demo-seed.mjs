// A local demo database for the Simple mode demo path (scripts/demo-path.mjs): one
// user per role and a fresh demo month. Refuses anything but a local database.
// Usage, with MONGODB_URI set in the shell to a local throwaway database:
//   node scripts/simple-demo-seed.mjs server
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.argv[2] || 'server');
const S = pathToFileURL(ROOT).href + '/';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(process.env.MONGODB_URI || '')) throw new Error('refusing: MONGODB_URI is not a local database');
const { config } = await import(S + 'src/config.js');
if (config.mongoUri !== process.env.MONGODB_URI) throw new Error('refusing: the server config is not using that database');
await (await import(S + 'src/app.js')).ensureDatabase();
const { User } = await import(S + 'src/models/index.js');
const { createUser } = await import(S + 'src/services/users.js');
const { systemActor } = await import(S + 'src/auth/roles.js');
const setup = systemActor({ id: 'system:demo-setup', name: 'Demo setup', roles: ['admin'] });
const PEOPLE = [
  { email: 'rita@demo.example', name: 'Rita Reviewer', roles: ['reviewer'] },
  { email: 'priya@demo.example', name: 'Priya Approver', roles: ['approver'] },
  { email: 'sam@demo.example', name: 'Sam Payer', roles: ['payer'] },
  { email: 'ada@demo.example', name: 'Ada Admin', roles: ['admin'] },
];
for (const p of PEOPLE) if (!(await User.findOne({ email: p.email }))) await createUser({ ...p, password: 'demo password 2026' }, setup);
const { loadDemoMonth } = await import(S + 'src/services/demo.js');
console.log(JSON.stringify(await loadDemoMonth()));
const mongoose = (await import(S + 'node_modules/mongoose/index.js')).default;
await mongoose.disconnect();
process.exit(0);
