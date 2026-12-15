#!/usr/bin/env node
// Sets or checks the release version in every file that carries it.
//   node scripts/version.mjs set 1.15.0
//   node scripts/version.mjs check 1.15.0   (exit 1 and list the files that differ)
import fs from 'node:fs';

const PIN = /^roku-mcp@/;
// Each entry: file, and a function that returns the [object, key] pairs holding the version.
const FIELDS = [
  ['package.json', (j) => [[j, 'version']]],
  ['package-lock.json', (j) => [[j, 'version'], [j.packages[''], 'version']]],
  ['plugin/.claude-plugin/plugin.json', (j) => [[j, 'version']]],
  ['.claude-plugin/marketplace.json', (j) => [[j.metadata, 'version'], [j.plugins[0], 'version']]],
  ['.cursor-plugin/plugin.json', (j) => [[j, 'version']]],
  ['.cursor-plugin/marketplace.json', (j) => [[j.plugins[0], 'version']]],
  ['server.json', (j) => [[j, 'version'], [j.packages[0], 'version']]],
];
// The plugin starts `npx -y roku-mcp@<version>`: the pin must match too.
const PINS = ['plugin/.mcp.json', 'mcp.json'];

const [mode, version] = process.argv.slice(2);
if (!['set', 'check'].includes(mode) || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version ?? '')) {
  console.error('usage: node scripts/version.mjs set|check <x.y.z>');
  process.exit(2);
}

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, json) => fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
const wrong = [];

for (const [file, fields] of FIELDS) {
  const json = read(file);
  for (const [obj, key] of fields(json)) {
    if (obj[key] !== version) wrong.push(`${file}: ${obj[key]}`);
    obj[key] = version;
  }
  if (mode === 'set') write(file, json);
}
for (const file of PINS) {
  const json = read(file);
  for (const server of Object.values(json.mcpServers)) {
    server.args = server.args.map((arg) => {
      if (!PIN.test(arg)) return arg;
      if (arg !== `roku-mcp@${version}`) wrong.push(`${file}: ${arg}`);
      return `roku-mcp@${version}`;
    });
  }
  if (mode === 'set') write(file, json);
}

if (mode === 'check' && wrong.length) {
  console.error(`Version ${version} expected; these differ:\n  ${wrong.join('\n  ')}`);
  process.exit(1);
}
console.log(mode === 'set' ? `Set ${version} in ${FIELDS.length + PINS.length} files.` : `All files carry ${version}.`);
