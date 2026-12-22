import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { InvalidUri, loadVault } from './vault.mjs';

const assets = new Map([
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function hostLabel(value) {
  return value.includes(':') && !value.startsWith('[') ? '[' + value + ']' : value;
}

function trustedRequest(request, host) {
  const { localAddress, localPort } = request.socket;
  const local = localAddress?.replace(/^::ffff:/, '');
  const allowed = new Set([host, local, localAddress]);
  if (local === '127.0.0.1' || local === '::1') allowed.add('localhost');
  const authorities = [...allowed].filter(Boolean).map((name) => hostLabel(name.toLowerCase()) + ':' + localPort);
  const authority = request.headers.host?.toLowerCase();
  if (!authorities.includes(authority) && !(localPort === 80 && authorities.includes(authority + ':80'))) return false;
  if (request.headers.origin && request.headers.origin !== 'http://' + authority) return false;
  return !['cross-site', 'same-site'].includes(request.headers['sec-fetch-site']);
}

export function createStudioServer({ vaultDir, host = '127.0.0.1' }) {
  let snapshot;
  let validUntil = 0;
  function currentVault(refresh = false) {
    if (!snapshot || Date.now() >= validUntil || (refresh && validUntil !== Infinity)) {
      validUntil = Infinity;
      snapshot = loadVault(vaultDir).then((vault) => {
        validUntil = Date.now() + 1000;
        return vault;
      }, (error) => {
        snapshot = undefined;
        throw error;
      });
    }
    return snapshot;
  }

  return http.createServer(async (request, response) => {
    function send(status, payload, type = 'application/json') {
      response.writeHead(status, { ...headers, 'Content-Type': type + '; charset=utf-8' });
      response.end(type === 'application/json' ? JSON.stringify(payload) : payload);
    }

    if (!trustedRequest(request, host)) return send(403, { error: 'Request origin is forbidden.' });
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return send(405, { error: 'Only GET is supported.' });
    }

    try {
      if (!request.url?.startsWith('/') || /^\/[\\/]/.test(request.url)) return send(400, { error: 'Invalid request path.' });
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      const asset = assets.get(pathname);
      if (asset) {
        const [file, type] = asset;
        return send(200, await readFile(new URL('../public/' + file, import.meta.url)), type);
      }
      switch (pathname) {
        case '/api/overview': return send(200, await (await currentVault()).overview());
        case '/api/graph': return send(200, (await currentVault(searchParams.get('refresh') === '1')).graph);
        case '/api/search':
          return send(200, (await currentVault()).search({
            q: searchParams.get('q') ?? '',
            kind: searchParams.get('kind') ?? '',
            project: searchParams.get('project') ?? '',
          }));
        case '/api/note': {
          const note = await (await currentVault()).note(searchParams.get('uri'));
          return note ? send(200, note) : send(404, { error: 'Note not found.' });
        }
        default: return send(404, { error: 'Route not found.' });
      }
    } catch (error) {
      if (error instanceof InvalidUri) return send(400, { error: error.message });
      return send(500, { error: 'Could not read the vault or application files.' });
    }
  });
}
