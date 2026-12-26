import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTransport } from './transport.mjs';

const run = promisify(execFile);
const plugin = 'codex-session-image-limit';
const providerId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,150}$/;
const local = port => 'http://127.0.0.1:' + port + '/v1';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function cli(...args) {
  let exe = process.env.MAGPIE_EXE || 'magpie';
  if (process.platform === 'win32') {
    const consoleExe = exe.replace(/\.exe$/i, '.com');
    if (fs.existsSync(consoleExe)) exe = consoleExe;
  }
  const { stdout } = await run(exe, args, { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trimEnd();
}

// Read only the endpoint lines at the beginning of the CLI's provider view.
// The rest of the output is never logged, persisted or handed to the page.
async function endpoints(id) {
  if (!providerId.test(id)) throw Error('unsupported');
  const [heading, ...lines] = (await cli('provider', 'show', id)).split(/\r?\n/);
  if (!heading.trimEnd().endsWith('  ' + id + '  custom')) throw Error('unsupported');
  const result = {};
  for (const line of lines) {
    const field = /^  (chat|responses)\s+(\S+)\s*$/.exec(line);
    if (!field) break;
    result[field[1]] = field[2];
  }
  if (!Object.keys(result).length) throw Error('unsupported');
  return result;
}

function originOf(address) {
  let url;
  try { url = new URL(address); } catch { throw Error('unsupported'); }
  // Only an ordinary /v1 base, without URL credentials, queries or fragments.
  if (![url.origin + '/v1', url.origin + '/v1/'].includes(address)) throw Error('unsupported');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw Error('unsupported');
  if (url.hostname === '127.0.0.1' && url.port === (process.env.MAGPIE_ADDR || '').split(':').pop()) throw Error('unsupported');
  return url.origin;
}

async function change(id, pairs) {
  const args = Object.entries(pairs).map(([name, value]) => (name === 'chat' ? 'url' : 'responses') + '=' + value);
  if (!args.length) return;
  await cli('provider', 'set', id, ...args);
  const after = await endpoints(id);
  if (Object.entries(pairs).some(([name, value]) => after[name] !== value)) throw Error('changed');
}

function save(file, routes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(routes, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function open(route, options) {
  return startTransport({ port: route.port, upstream: route.upstream, providerId: route.id, options });
}

async function resume(route, options) {
  for (let attempt = 0; ; attempt++) {
    try { return open(route, options); }
    catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= 24) throw error;
      await pause(250); // A previous plugin host can still be draining.
    }
  }
}

async function restore(route) {
  const current = await endpoints(route.id);
  const restore = {};
  for (const [key, url] of Object.entries(route.original)) {
    // A URL changed by the user while the relay was running wins.
    if (current[key] === local(route.port)) restore[key] = url;
  }
  await change(route.id, restore);
}

async function legacyIds(port) {
  const ids = [];
  for (const line of (await cli('providers')).split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const at = fields.indexOf('127.0.0.1:' + port);
    if (at > 0 && providerId.test(fields[at - 1])) ids.push(fields[at - 1]);
  }
  return ids;
}

async function restoreLegacy(transport) {
  const port = transport.port ?? 3426;
  const base = new URL('/v1', transport.upstream).href;
  const ids = await legacyIds(port);
  if (!ids.length) throw Error('legacy');
  for (const id of ids) await restore({ id, port, original: { chat: base, responses: base } });
}

function errorCode(error) {
  if (['unsupported', 'changed', 'legacy', 'conflict'].includes(error.message)) return error.message;
  return error.code === 'EADDRINUSE' ? 'busy' : 'failed';
}

// Keep recovery data in a separate, per-machine journal. An interrupted
// enable/restore can safely resume using only URLs owned by this operation.
export async function runRelays(file, options) {
  const routes = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const servers = new Map();
  const errors = [];
  const legacy = options.transport?.enabled === true;
  const request = options.summaryRequest;
  if (legacy) {
    try {
      const old = { ...options.transport, port: options.transport.port ?? 3426, id: options.legacyProvider };
      if (!Number.isInteger(old.port) || old.port < 1 || old.port > 65535) throw Error('legacy');
      servers.set('legacy', await resume(old, options));
    } catch (error) { errors.push({ id: '旧版转发', code: errorCode(error) }); }
  }
  for (const route of routes) {
    try { servers.set(route.id, await resume(route, options)); }
    catch (error) { errors.push({ id: route.id, code: errorCode(error) }); }
  }
  if (!request?.id || !Array.isArray(request.providers)) {
    if (errors.length) console.error('codex-session-image-limit: check local relay ports in the settings page');
    return;
  }
  const readOptions = async () => JSON.parse(await cli('plugin', 'options', plugin));
  if ((await readOptions()).summaryRequest?.id !== request.id) return;
  const targets = new Set(request.providers.filter(id => typeof id === 'string' && providerId.test(id)));
  if (options.enabled === false) targets.clear();
  let legacyRestored = false;
  let legacyProvider = options.legacyProvider;
  if (legacy && request.releaseLegacy) {
    try {
      await restoreLegacy(options.transport);
      legacyRestored = true;
    } catch { errors.push({ id: '旧版转发', code: 'legacy' }); }
  } else if (legacy && options.scope === 'selected') {
    const ids = await legacyIds(options.transport.port ?? 3426);
    if (ids.length === 1) legacyProvider = ids[0];
  }
  for (const route of [...routes]) {
    if (targets.has(route.id)) continue;
    try {
      await restore(route);
      routes.splice(routes.indexOf(route), 1);
      save(file, routes);
      servers.get(route.id)?.stop(false);
    } catch (error) { errors.push({ id: route.id, code: errorCode(error) }); }
  }
  for (const id of targets) {
    try {
      if (options.scope === 'selected' && !options.providers?.includes(id)) throw Error('conflict');
      const current = await endpoints(id);
      let route = routes.find(item => item.id === id);
      if (!route) {
        const origins = new Set(Object.values(current).map(originOf));
        if (origins.size !== 1) throw Error('unsupported');
        const [upstream] = origins;
        const taken = [...servers.values()].some(server => server.url.origin === upstream);
        if (taken || Object.values(current).includes(local(options.transport?.port ?? 3426)) && legacy) throw Error('conflict');
        route = { id, original: current, upstream, port: 0 };
        const server = open(route, options);
        route.port = server.port;
        servers.set(id, server);
        routes.push(route);
        save(file, routes); // Persist the exact originals before touching Magpie.
      }
      if (!servers.has(id)) continue;
      const update = {};
      for (const [name, value] of Object.entries(route.original)) {
        if (current[name] === local(route.port)) continue;
        if (current[name] !== value) throw Error('changed');
        update[name] = local(route.port);
      }
      await change(id, update);
    } catch (error) { errors.push({ id, code: errorCode(error) }); }
  }
  const latest = await readOptions();
  if (latest.summaryRequest?.id !== request.id) return;
  delete latest.summaryRequest;
  if (legacyRestored) {
    delete latest.transport;
    delete latest.legacyProvider;
  } else if (legacyProvider) latest.legacyProvider = legacyProvider;
  latest.summaryStatus = { id: request.id, routes: routes.map(({ id, port }) => ({ id, port })), errors };
  void cli('plugin', 'options', plugin, JSON.stringify(latest)).catch(() => {
    console.error('codex-session-image-limit: could not publish the local relay status');
  });
}
