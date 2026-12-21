// tsc does not copy non-TypeScript files; the node icon must sit next to the compiled node.
const fs = require('node:fs');
const path = require('node:path');

const src = path.join(__dirname, '..', 'nodes', 'Smb', 'smb.svg');
const destDir = path.join(__dirname, '..', 'dist', 'nodes', 'Smb');
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, path.join(destDir, 'smb.svg'));
console.log('copied smb.svg');
