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

// A matching old host gets time to drain. Its health response alone never
// authorizes sending a provider's traffic to a listener we did not start.
async function listener(route) {
  try {
    const response = await fetch('http://127.0.0.1:' + route.port + '/healthz', {
      redirect: 'error', signal: AbortSignal.timeout(800), keepalive: false,
    });
    const length = Number(response.headers.get('content-length'));
    if (!response.ok || !length || length > 4096 || !response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel();
      return;
    }
    const info = await response.json();
    if (info.service !== 'codex-session-image-limit' || info.upstream !== route.upstream ||
        !Number.isInteger(info.pid) || info.pid <= 0) return;
    // 1.3.2 did not include the provider ID.
    if (info.providerId === route.id || (info.providerId == null && info.pid !== process.pid)) return info.pid;
  } catch { /* A closed socket and an unrelated listener both fail the check. */ }
}

async function listen(route, options, reserved = new Set()) {
  let retries = route.port ? 2 : 5;
  for (let attempt = 0; ; attempt++) {
    let server;
    try {
      server = startTransport({ port: route.port, upstream: route.upstream, providerId: route.id, options });
      if (reserved.has(server.port) || server.url.origin === route.upstream) {
        throw Object.assign(Error('reserved'), { code: 'EADDRINUSE' });
      }
      const bound = { ...route, port: server.port };
      if (await listener(bound) !== process.pid && await listener(bound) !== process.pid) throw Error('unhealthy');
      return server;
    } catch (error) {
      server?.stop(false);
      const unavailable = ['EADDRINUSE', 'EACCES'].includes(error.code);
      if ((!unavailable && error.message !== 'unhealthy') || attempt >= retries) throw error;
      if (unavailable && route.port && attempt === 0 && await listener(route)) {
        // Pre-handoff releases may still be streaming when the host reloads.
        // A foreign listener never gets this grace period.
        retries = 180;
      }
      if (route.port) await pause(attempt < 10 ? 100 : 500);
      else await pause(100 * (attempt + 1));
    }
  }
}

function portsOf(route) {
  return [route.port, ...(route.previousPorts ?? [])];
}

function owns(route, address) {
  return portsOf(route).some(port => address === local(port));
}

async function restore(route) {
  const current = await endpoints(route.id);
  if (!Object.keys(current).length) throw Error('unsupported');
  const restore = {};
  for (const [key, url] of Object.entries(route.original)) {
    // A URL changed by the user while the relay was running wins.
    if (owns(route, current[key])) restore[key] = url;
  }
  await change(route.id, restore);
}

// v1.2 saved a single upstream without a provider ID. The provider list
// shows just one host, so a changed Chat URL can hide a local Responses URL.
async function retireFixedPort(transport, routes) {
  if (!transport?.enabled) return;
  const port = transport.port ?? 3426;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('migration');
  if (routes.some(route => portsOf(route).includes(port))) return;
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
  if (['unsupported', 'changed', 'conflict', 'unhealthy', 'direct', 'recovery'].includes(error.message)) return error.message;
  return ['EADDRINUSE', 'EACCES'].includes(error.code) ? 'busy' : 'failed';
}

// Only one gateway host may change a journal at a time. A host can be
// terminated during a CLI call, so a lock left by a dead PID is reclaimable.
async function acquire(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  const owner = String(process.pid);
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      fs.writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    try {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      if (pid > 0) {
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === 'ESRCH') fs.unlinkSync(lock); }
      } else if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await pause(100);
  }
  throw Error('Timed out waiting for a relay update');
}

function journal(file) {
  const routes = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  function record(id, route) {
    const next = routes.slice();
    const index = next.findIndex(item => item.id === id);
    if (!route && index === -1) return;
    if (!route) next.splice(index, 1);
    else if (index === -1) next.push(route);
    else next[index] = route;
    save(file, next);
    routes.splice(0, routes.length, ...next);
  }
  return { routes, record };
}

function newRoute(id, current, routes) {
  const origins = new Set(Object.values(current).map(originOf));
  if (origins.size !== 1) throw Error('unsupported');
  const [upstream] = origins;
  if (routes.some(route => owns(route, upstream + '/v1'))) throw Error('conflict');
  return { id, original: current, upstream, port: 0 };
}

async function disconnect(route, state) {
  await restore(route);
  state.record(route.id, null);
  state.servers.get(route.id)?.stop(false);
  state.servers.delete(route.id);
}

// Write both addresses before a switch. If Magpie restarts in the middle,
// either address can be recognized and restored, including a split pair.
async function connect(id, state, options) {
  const { routes, servers, record } = state;
  const existing = routes.find(route => route.id === id);
  let current = await endpoints(id);
  if (!Object.keys(current).length) throw Error('unsupported');
  let route = existing ?? newRoute(id, current, routes);
  if (!servers.has(id)) {
    if (existing && !options.summaryRequest && !Object.values(current).some(url => owns(route, url))) {
      record(id, null);
      throw Error('changed');
    }
    const reserved = new Set(routes.flatMap(portsOf));
    const server = await listen({ ...route, port: 0 }, options, reserved);
    try {
      const previousPorts = portsOf(route).filter(port => port && Object.values(current).includes(local(port)));
      route = { ...route, port: server.port };
      if (previousPorts.length) route.previousPorts = previousPorts;
      else delete route.previousPorts;
      record(id, route);
      servers.set(id, server);
    } catch (error) {
      server.stop(false);
      throw error;
    }
  }
  const update = {};
  let edited = false;
  try {
    // Re-read after allocation. An automatic repair only moves endpoints
    // still pointing at this relay. An explicit save can enable originals.
    if (!existing || route.previousPorts) current = await endpoints(id);
    for (const [key, original] of Object.entries(route.original)) {
      if (current[key] === local(route.port)) continue;
      if (owns(route, current[key]) || (options.summaryRequest && current[key] === original)) {
        update[key] = local(route.port);
      } else edited = true;
    }
    await change(id, update);
  } catch {
    // Never roll back to a port now occupied by a different application.
    // If restoration also fails, keep the listener and the full journal.
    try { await disconnect(route, state); }
    catch { throw Error('recovery'); }
    throw Error('direct');
  }
  if (route.previousPorts) {
    const { previousPorts, ...committed } = route;
    record(id, committed);
    state.moved.set(id, previousPorts[0]);
  }
  if (edited) throw Error('changed');
}

function pendingRestores(status) {
  const pending = new Set();
  if (!Array.isArray(status?.requested)) return pending;
  for (const error of status.errors ?? []) {
    if (error.code === 'recovery' && !status.requested.includes(error.id)) pending.add(error.id);
  }
  return pending;
}

export async function reconcile(file, options, servers) {
  const { routes, record } = journal(file);
  const request = options.summaryRequest;
  if (request && (!request.id || !Array.isArray(request.providers))) return;
  const previous = options.summaryStatus ?? {};
  const restoring = pendingRestores(previous);
  const requested = request?.providers ?? routes.map(r => r.id).filter(id => !restoring.has(id));
  const targets = new Set(requested.filter(id => typeof id === 'string' && providerId.test(id)));
  if (request && options.enabled === false) targets.clear();
  const state = { routes, record, servers, moved: new Map() };
  const failures = new Map();
  // Start independent routes together. A single occupied port should not
  // delay an unrelated provider or turn a successful restore into an error.
  await Promise.all(routes.map(async route => {
    if (servers.has(route.id) || !targets.has(route.id)) return;
    try { servers.set(route.id, await listen(route, options)); }
    catch (error) { failures.set(route.id, error); }
  }));
  const migrate = options.transport && (request || !previous.errors?.some(e => e.code === 'migration'));
  const repair = new Set(failures.keys());
  const errors = request ? [] : (previous.errors ?? []).filter(e => !restoring.has(e.id) && !routes.some(r => r.id === e.id));
  if (!request) {
    for (const route of routes) {
      if (route.previousPorts || restoring.has(route.id)) repair.add(route.id);
      if (repair.has(route.id)) continue;
      // A healthy listener alone cannot confirm that both provider URLs use it.
      // Inspect edits without reclaiming an address the user has changed.
      try {
        const current = await endpoints(route.id);
        if (Object.keys(route.original).some(key => current[key] !== local(route.port))) throw Error('changed');
      } catch (error) {
        errors.push({ id: route.id, port: route.port, code: errorCode(error) });
      }
    }
  }
  const listed = previous.routes ?? [];
  const portsMatch = listed.length === routes.length && routes.every(r => listed.some(p => p.id === r.id && p.port === r.port));
  if (!request && !migrate && !repair.size && portsMatch && isDeepStrictEqual(errors, previous.errors ?? [])) return true;

  // The local copy and a disabled GitHub copy can share the short name.
  const { loaded, plugins } = JSON.parse(await cli('plugin', 'list', '--json'));
  const plugin = loaded.find(p => p.files?.includes(import.meta.path))?.spec ?? path.dirname(import.meta.path);
  if (!plugins.some(p => p.spec === plugin && !p.off)) return;
  const readOptions = async () => JSON.parse(await cli('plugin', 'options', plugin));
  const isCurrent = current => isDeepStrictEqual(current.summaryRequest, request) &&
    isDeepStrictEqual(current.transport, options.transport) && isDeepStrictEqual(current.summaryStatus, options.summaryStatus);
  if (!isCurrent(await readOptions())) return;

  let migrationFailed = false;
  if (migrate) {
    try { await retireFixedPort(options.transport, routes); }
    catch {
      migrationFailed = true;
      errors.push({ id: '恢复直连', code: 'migration' });
    }
  }
  if (!migrationFailed) {
    for (const route of [...routes]) {
      if (targets.has(route.id)) continue;
      try { await disconnect(route, state); }
      catch {
        errors.push({ id: route.id, port: route.port, code: 'recovery' });
        if (!servers.has(route.id)) {
          try { servers.set(route.id, await listen(route, options)); } catch { /* Keep the journal for retry. */ }
        }
      }
    }
    for (const id of targets) {
      if (!request && !repair.has(id)) continue;
      const route = routes.find(r => r.id === id);
      try {
        if (request && options.scope === 'selected' && !options.providers?.includes(id)) throw Error('conflict');
        const failure = failures.get(id);
        if (failure && !['busy', 'unhealthy'].includes(errorCode(failure))) throw failure;
        await connect(id, state, options);
      } catch (error) {
        const issue = { id, code: errorCode(error) };
        if (route) issue.port = route.port;
        // Allocation, health checks and the journal write can all fail before
        // connect() reaches its URL-switch rollback. Never leave a dead port
        // configured if the original addresses can still be restored.
        if (route && routes.includes(route) && !servers.has(id)) {
          try { await disconnect(route, state); issue.code = 'direct'; }
          catch { issue.code = 'recovery'; }
        }
        errors.push(issue);
      }
    }
  }
  const latest = await readOptions();
  if (!isCurrent(latest)) return;
  delete latest.summaryRequest;
  if (migrate && !migrationFailed) {
    delete latest.transport;
    delete latest.legacyProvider;
  }
  const active = routes.map(({ id, port }) => {
    const old = listed.find(r => r.id === id);
    let movedFrom = state.moved.get(id);
    if (!movedFrom && old && old.port !== port) movedFrom = old.port;
    if (!movedFrom && !request) movedFrom = old?.movedFrom;
    return movedFrom ? { id, port, movedFrom } : { id, port };
  });
  const status = { routes: active, errors };
  if (request || previous.id) status.id = request?.id ?? previous.id;
  // A route retained for recovery may be one the user asked to disconnect.
  // Preserve the explicit selection across reloads, including an empty list.
  const desired = request ? [...targets] : previous.requested;
  if (errors.length && Array.isArray(desired)) status.requested = desired;
  // Saving options reloads the host. Only publish actual transitions.
  if (!request && !migrate && isDeepStrictEqual(status, previous)) return true;
  latest.summaryStatus = status;
  await cli('plugin', 'options', plugin, JSON.stringify(latest));
}

export async function runRelays(file, options) {
  const servers = new Map();
  // A Magpie reload may run two generations for as long as an open stream.
  // Transfer the listener under the journal lock. The old host drains its
  // existing requests and never competes with the new one for the port.
  const ownerFile = file + '.owner';
  let claimed = false;
  let retired = false;
  let watcher;
  function checkOwner() {
    if (retired || !claimed) return;
    let owner;
    try { owner = Number(fs.readFileSync(ownerFile, 'utf8')); }
    catch { return; }
    if (!Number.isInteger(owner) || owner <= 0 || owner === process.pid) return;
    retired = true;
    watcher?.close();
    for (const server of servers.values()) server.stop(false);
    servers.clear();
  }
  function claim() {
    save(ownerFile, process.pid);
    claimed = true;
    try {
      watcher = fs.watch(path.dirname(file), { persistent: false }, (_, name) => {
        if (!name || name === path.basename(ownerFile)) checkOwner();
      });
      watcher.on('error', () => watcher.close());
    } catch { /* The regular monitor also checks ownership. */ }
  }
  // Check only the file timestamp here. Provider addresses always come from
  // the CLI, and an idle gateway need not launch it on every health check.
  const providerFile = path.resolve(path.dirname(file), '../magpie/providers.json');
  function providerRevision() {
    try { return fs.statSync(providerFile, { throwIfNoEntry: false })?.mtimeMs; }
    catch { return undefined; }
  }
  let checkedRevision = providerRevision();
  const retryRestore = pendingRestores(options.summaryStatus).size > 0;
  async function refresh() {
    const release = await acquire(file);
    try {
      if (!claimed) claim();
      else checkOwner();
      if (retired) return;
      return await reconcile(file, options, servers);
    }
    finally { release(); }
  }
  // Publishing a status change makes Magpie reload this host.
  async function monitor() {
    try {
      checkOwner();
      if (retired) return;
      const { routes } = journal(file);
      let missing = false;
      for (const route of routes) {
        const server = servers.get(route.id);
        if (server?.port && server.port !== route.port) return;
        if (server && (await listener(route) === process.pid || await listener(route) === process.pid)) continue;
        server?.stop(false);
        servers.delete(route.id);
        missing = true;
      }
      const revision = providerRevision();
      const retryRead = options.summaryStatus?.errors?.some(e => e.code === 'failed' && servers.has(e.id));
      if (missing || retryRestore || retryRead || revision !== checkedRevision) {
        if (!await refresh()) return;
        checkedRevision = revision;
      }
    } catch { console.error('codex-session-image-limit: could not check the local relay'); }
    setTimeout(monitor, 15000).unref();
  }
  async function start() {
    try {
      if (await refresh() && journal(file).routes.length) setTimeout(monitor, 15000).unref();
    } catch {
      console.error('codex-session-image-limit: retrying local relay setup in 15 seconds');
      setTimeout(start, 15000).unref();
    }
  }
  await start();
}
