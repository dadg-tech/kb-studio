#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createStudioServer, hostLabel } from '../src/server.mjs';

const help = `Usage: kb-studio [options]

  --vault <dir>   Vault directory (KB_VAULT_DIR or ./vault)
  --port <n>      HTTP port (default 4173)
  --host <addr>   Bind address (default 127.0.0.1)
  --help          Show usage
  --version       Show version
`;

try {
  const { values } = parseArgs({
    options: {
      vault: { type: 'string', default: process.env.KB_VAULT_DIR || './vault' },
      port: { type: 'string', default: '4173' },
      host: { type: 'string', default: '127.0.0.1' },
      help: { type: 'boolean' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(help);
  } else if (values.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version);
  } else {
    if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error('Port must be an integer between 0 and 65535.');
    if (!values.host.trim()) throw new Error('Host must be a non-empty address.');
    if (!values.vault || !(await stat(values.vault).catch(() => null))?.isDirectory()) {
      throw new Error('Vault directory does not exist or is inaccessible. Set --vault or KB_VAULT_DIR.');
    }
    const server = createStudioServer({ vaultDir: values.vault, host: values.host });
    server.on('error', (error) => {
      console.error('kb-studio: ' + error.message);
      process.exitCode = 1;
    });
    server.listen(Number(values.port), values.host, () => {
      console.log('KB Studio is listening on http://' + hostLabel(values.host) + ':' + server.address().port);
    });
  }
} catch (error) {
  console.error('kb-studio: ' + error.message);
  process.exitCode = 1;
}
