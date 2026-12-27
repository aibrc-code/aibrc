import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const dir = fileURLToPath(new URL('packages/indexer/', root));
rmSync(new URL('packages/indexer/dist/', root), { recursive: true, force: true });
mkdirSync(new URL('packages/indexer/dist/', root), { recursive: true });
execFileSync(process.execPath, [fileURLToPath(new URL('node_modules/typescript/bin/tsc', root)), '-p', 'tsconfig.json'], { cwd: dir, stdio: 'inherit' });
// A release without a record remains a legacy build. A partial release is invalid.
const record = new URL('config/aibrc-activation.json', root);
const manifestPin = new URL('config/protocol-manifest.sha256', root);
const readme = readFileSync(new URL('README.md', root), 'utf8');
const digest = /Its SHA-256 is `([0-9a-f]{64})`/.exec(readme.split('## Activation context')[1]?.split('\n## ')[0] ?? '')?.[1];
let pins = null;
if (lstatSync(record, { throwIfNoEntry: false }) || lstatSync(manifestPin, { throwIfNoEntry: false }) || digest) {
  const base = readFileSync(manifestPin, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(base) || !digest) throw Error('ACTIVATION_RELEASE_INCOMPLETE');
  pins = { base, digest };
  copyFileSync(record, new URL('packages/indexer/dist/aibrc-activation.json', root));
}
for (const name of ['cli', 'index']) {
  await build({ absWorkingDir: dir, entryPoints: [`src/${name}.ts`], outfile: `dist/${name}.js`,
    define: { __AIBRC_MAINNET_PINS__: JSON.stringify(pins) },
    bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22.16', sourcemap: false,
    legalComments: 'eof' });
}
// The one published release source is copied verbatim, never independently edited.
copyFileSync(new URL('config/release.json', root), new URL('packages/indexer/dist/release.json', root));
