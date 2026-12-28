// Both launchers must check the target service, not the installer's packages.
// A directory alone is insufficient when Node or the native ABI has changed.
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const load = createRequire(resolve(process.argv[2], 'package.json'));
try {
  for (const name of ['express', 'dotenv', 'uuid']) load.resolve(name);
  const Database = load('better-sqlite3');
  new Database(':memory:').close();
} catch (error) {
  console.error('Canvas needs its Node dependencies and a compatible better-sqlite3 build:', error.message);
  process.exitCode = 1;
}
