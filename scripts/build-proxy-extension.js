const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'src', 'proxy-extension');
const OUTPUT = path.join(ROOT, 'dist', 'chatgpt-proxy-compatibility');
const FILES = ['manifest.json', 'rules.json', 'README.md'];

fs.rmSync(OUTPUT, { recursive: true, force: true });
fs.mkdirSync(OUTPUT, { recursive: true });
for (const file of FILES) {
  fs.copyFileSync(path.join(SOURCE, file), path.join(OUTPUT, file));
}
console.log(`Built ${path.relative(ROOT, OUTPUT)}.`);
