// Node 20 does not expand globs passed to `node --test`, so list the compiled tests here.
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = join(__dirname, '..', 'dist', 'test');
const files = readdirSync(dir)
	.filter((f) => f.endsWith('.test.js'))
	.map((f) => join(dir, f));

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status ?? 1);
