import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { startTransport } from './transport.mjs';

const run = promisify(execFile);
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

// v1.2 saved a single upstream without a provider ID. The provider list
// shows just one host, so a changed Chat URL can hide a local Responses URL.
async function retireFixedPort(transport, routes) {
  if (!transport?.enabled) return;
  const port = transport.port ?? 3426;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('migration');
  if (routes.some(route => route.port === port)) return;
  const base = transport.upstream.replace(/\/$/, '') + '/v1';
  originOf(base);
  if (base === local(port)) throw Error('migration');
  const original = { chat: base, responses: base };
  const providers = await cli('providers');
  const ids = Array.from(providers.matchAll(/\s+custom\s+(\S+)\s+/g), match => match[1]);
  // Magpie can merge identical providers on save. Find the affected IDs
  // before any writes and recheck their individual URLs just before restoring.
  const affected = [];
  for (let i = 0; i < ids.length; i += 4) {
    const batch = ids.slice(i, i + 4);
    const addresses = await Promise.all(batch.map(endpoints));
    for (const [index, current] of addresses.entries()) {
      if (Object.values(current).includes(local(port))) affected.push(batch[index]);
    }
  }
  for (const id of affected) await restore({ id, port, original });
}

function errorCode(error) {
  if (['unsupported', 'changed', 'conflict'].includes(error.message)) return error.message;
  return error.code === 'EADDRINUSE' ? 'busy' : 'failed';
}

// Keep recovery data in a separate, per-machine journal. An interrupted
// enable/restore can safely resume using only URLs owned by this operation.
export async function runRelays(file, options) {
  const routes = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const servers = new Map();
  const errors = [];
  const request = options.summaryRequest;
  for (const route of routes) {
    try { servers.set(route.id, await resume(route, options)); }
    catch (error) { errors.push({ id: route.id, code: errorCode(error) }); }
  }
  // Publishing an error reloads the plugin. Wait for a settings save to retry.
  const retryNeeded = options.summaryStatus?.errors?.some(e => e.code === 'migration');
  if (!request && (!options.transport || retryNeeded)) {
    if (errors.length) console.error('codex-session-image-limit: check local relay ports in the settings page');
    return;
  }
  if (request && (!request.id || !Array.isArray(request.providers))) return;
  // A local install and a disabled GitHub copy can share the same short name.
  const { loaded, plugins } = JSON.parse(await cli('plugin', 'list', '--json'));
  const plugin = loaded.find(p => p.files?.includes(import.meta.path))?.spec ?? 'codex-session-image-limit';
  const readOptions = async () => JSON.parse(await cli('plugin', 'options', plugin));
  const isCurrent = current => current.summaryRequest?.id === request?.id &&
    isDeepStrictEqual(current.transport, options.transport);
  const installed = plugins.find(p => p.spec === plugin && !p.off);
  if (!isCurrent(installed?.options ?? await readOptions())) return;
  try {
    await retireFixedPort(options.transport, routes);
  } catch {
    errors.push({ id: '恢复直连', code: 'migration' });
  }
  const migrationFailed = errors.some(e => e.code === 'migration');
  if (!migrationFailed && request) await applyTargets(file, options, routes, servers, errors);
  const latest = await readOptions();
  if (!isCurrent(latest)) return;
  delete latest.summaryRequest;
  if (!migrationFailed) {
    delete latest.transport;
    delete latest.legacyProvider;
  }
  latest.summaryStatus = { id: request?.id, routes: routes.map(({ id, port }) => ({ id, port })), errors };
  void cli('plugin', 'options', plugin, JSON.stringify(latest)).catch(() => {
    console.error('codex-session-image-limit: could not publish the local relay status');
  });
}

async function applyTargets(file, options, routes, servers, errors) {
  const request = options.summaryRequest;
  const targets = new Set(request.providers.filter(id => typeof id === 'string' && providerId.test(id)));
  if (options.enabled === false) targets.clear();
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
        if (taken) throw Error('conflict');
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
}
