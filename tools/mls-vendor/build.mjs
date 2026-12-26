// Only needed to reproduce or update the vendored browser build, never by the server.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const packages = ['ts-mls', '@hpke/core', '@hpke/common'];
const licenses = packages.map(name => {
  const dir = root + 'node_modules/' + name + '/';
  const metadata = JSON.parse(readFileSync(dir + 'package.json'));
  if (metadata.license !== 'MIT') throw new Error('Review license for ' + name);
  return name + '@' + metadata.version + '\n\n' + readFileSync(dir + 'LICENSE','utf8').trim();
}).join('\n\n');
const result = await build({
  absWorkingDir:root, entryPoints:['binding.js'], platform:'browser', target:'es2022', format:'esm',
  bundle:true, minify:true, write:false, metafile:true, external:['@noble/*'],
  banner:{ js:'// ts-mls browser subset. MIT notices in mls-license.txt. Rebuild via tools/mls-vendor.' },
});
const output = Object.values(result.metafile.outputs)[0];
// Other suites can reference optional peers. Only suite 1 is selected by this client.
// No external static module or network import may be required by the shipped bundle.
for (const entry of output.imports) {
  if (entry.kind !== 'dynamic-import' || !/^@(noble|hpke)\//.test(entry.path))
    throw new Error('Unexpected import: ' + entry.path);
}
for (const key of Object.keys(output.inputs)) {
  if (key === 'binding.js' || key === '(disabled):crypto') continue;
  if (!packages.some(pkg => key.startsWith('node_modules/' + pkg + '/')))
    throw new Error('Review additional bundled license: ' + key);
}
for (const [file, content] of [['mls.js',result.outputFiles[0].text], ['mls-license.txt',licenses + '\n']]) {
  const target = new URL('../../public/vendor/' + file, import.meta.url);
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8') !== content) throw new Error('Rebuild ' + file);
    console.log('Verified', file);
  } else writeFileSync(target, content);
}
