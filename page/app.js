'use strict';
const $ = id => document.getElementById(id);
const sizeButtons = [...document.querySelectorAll('[data-size]')];
const names = new Map();
let saved = {};
let selected = new Set();
let targets = new Set();
let size = '1024';
let dirty = false;
let busy = false;
let loaded = false;
let providersLoaded;
let loadingProviders = false;
const messages = {
  unsupported: '只支持使用同一个 /v1 地址的自定义 Responses 或 Chat 中转站。',
  conflict: '该地址已经过本机转发，或不在适用范围内。',
  busy: '本机端口被占用，请释放端口后重试或恢复直连。',
  changed: '接口地址已有变化，请核对中转站后重试。',
  migration: '部分接口未能恢复直连，请核对中转站地址后重新保存。',
  failed: '未能确认中转站地址，请重新读取后重试。',
};
function info(message, error = false) {
  $('feedback').textContent = message;
  $('feedback').classList.toggle('error', error);
}
function lock(value) {
  busy = value;
  $('controls').disabled = busy || !loaded;
  $('reload').disabled = busy;
  $('save').disabled = busy || !loaded;
}
function routes() { return saved.summaryStatus?.routes ?? []; }
function scoped() { return $('scope').value === 'selected'; }
function included(id) { return !scoped() || selected.has(id); }
function relayOn() { return $('enabled').checked && $('summaries').checked; }
function displayName(id) { return names.get(id) || id; }
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  }
  return value;
}
function same(a, b) { return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b)); }
function drawList(relay) {
  const picker = $(relay ? 'relayPicker' : 'normalPicker');
  const query = picker.querySelector('input').value.trim().toLowerCase();
  const list = picker.querySelector('.list');
  const chosen = relay ? targets : selected;
  const items = document.createDocumentFragment();
  const ids = new Set([...chosen, ...names.keys(), ...selected]);
  for (const id of ids) {
    if (relay && !included(id)) continue;
    const label = displayName(id);
    if (!(label + ' ' + id).toLowerCase().includes(query)) continue;
    const row = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = chosen.has(id);
    box.value = id;
    box.addEventListener('change', () => {
      if (box.checked) chosen.add(id);
      else chosen.delete(id);
      if (!relay) drawList(true);
      update();
    });
    row.append(box, document.createTextNode(label));
    const note = document.createElement('small');
    if (names.has(id)) note.textContent = label === id ? '' : id;
    else if (providersLoaded) note.textContent = '未在列表中找到';
    row.append(note);
    items.append(row);
  }
  if (!items.childNodes.length) {
    if (providersLoaded === undefined) items.append('正在读取中转站…');
    else items.append(providersLoaded ? '暂无匹配的中转站' : '读取中转站失败，请重新读取。');
  }
  list.replaceChildren(items);
}
function update() {
  const custom = size === 'custom';
  const value = custom ? Number($('custom').value) : Number(size);
  const limit = value % 1024 === 0 ? value / 1024 + ' MB' : value + ' KB';
  $('summary').textContent = $('enabled').checked ? '超过 ' + limit + ' 的图片才会压缩，原图保留。' : '已暂停图片压缩';
  $('limitHint').textContent = custom ? '请输入 64 到 32768 之间的整数，单位为 KB。' : '每张图片单独计算，1 MB = 1,048,576 字节。';
  $('customWrap').hidden = !custom;
  $('custom').disabled = !custom;
  for (const button of sizeButtons) button.setAttribute('aria-pressed', String(size === button.dataset.size));
  $('strategyHint').textContent = $('strategy').value === 'resolution' ? '适合屏幕截图。先压缩，仍超限时再缩小。' : '适合照片。优先保持较高编码质量，必要时提前缩小。';
  $('normalPicker').hidden = !scoped();
  $('count').textContent = scoped() ? '已选择 ' + selected.size + ' 个中转站' : '包括以后添加的中转站。';
  $('summaries').disabled = !$('enabled').checked;
  $('relayPanel').hidden = !relayOn();
  const active = routes();
  $('active').hidden = !active.length;
  $('restoreNote').hidden = !active.length || (relayOn() && active.every(r => targets.has(r.id) && included(r.id)));
  $('activeCount').textContent = '已登记 ' + active.length + ' 个本机转发地址';
}
function drawStatus() {
  const ports = routes().map(r => displayName(r.id) + ' · ' + r.port);
  $('ports').textContent = ports.length ? '本机端口（自动管理）　' + ports.join('，') : '';
  const errors = saved.summaryStatus?.errors ?? [];
  $('errors').textContent = errors.map(e => displayName(e.id) + '　' + (messages[e.code] ?? messages.failed)).join('\n');
  $('errors').hidden = !errors.length;
}
function fill(options) {
  saved = options ?? {};
  const limit = saved.limitKiB ?? 1024;
  size = sizeButtons.some(button => button.dataset.size === String(limit)) ? String(limit) : 'custom';
  $('custom').value = limit;
  $('enabled').checked = saved.enabled !== false;
  $('strategy').value = saved.strategy === 'quality' ? 'quality' : 'resolution';
  $('scope').value = saved.scope === 'selected' ? 'selected' : 'all';
  selected = new Set(saved.providers ?? []);
  targets = new Set(saved.summaryRequest?.providers ?? routes().map(r => r.id));
  $('summaries').checked = targets.size > 0;
  $('timeout').value = (saved.gatewayTimeoutMs ?? 12000) / 1000;
  drawStatus();
  for (const field of document.querySelectorAll('input[type=search]')) field.value = '';
  drawList(false);
  drawList(true);
  update();
  dirty = false;
  loaded = true;
}
function build() {
  if (scoped() && !selected.size && $('enabled').checked) throw Error('请至少勾选一个适用中转站。');
  const providers = relayOn() ? [...targets].filter(included) : [];
  if (relayOn() && !providers.length) throw Error('请勾选要处理摘要的中转站。');
  const next = {
    ...saved, enabled: $('enabled').checked, strategy: $('strategy').value,
    limitKiB: Number(size === 'custom' ? $('custom').value : size),
    gatewayTimeoutMs: Math.round(Number($('timeout').value) * 1000),
    scope: $('scope').value, providers: [...selected],
  };
  const active = routes().map(route => route.id);
  const targetsChanged = active.length !== providers.length || active.some(id => !providers.includes(id));
  if (targetsChanged || saved.summaryRequest || saved.transport || saved.summaryStatus?.errors?.length) {
    const id = [...crypto.getRandomValues(new Uint32Array(4))].join('-');
    next.summaryRequest = { id, providers };
  }
  return next;
}
async function readOptions() { return (await magpie.options.get()) ?? {}; }
async function writeOptions(options) {
  try { return await magpie.options.set(options); }
  catch (error) {
    if (!String(error?.message).includes('once a second at most')) throw error;
    await new Promise(resolve => setTimeout(resolve, 1100));
    return magpie.options.set(options);
  }
}
async function loadProviders() {
  if (loadingProviders) return;
  loadingProviders = true;
  try {
    const providers = await magpie.read('providers:list');
    providersLoaded = Array.isArray(providers);
    names.clear();
    if (providersLoaded) for (const p of providers) if (p.id) names.set(p.id, p.name || p.id);
  } catch { providersLoaded = false; }
  finally { loadingProviders = false; }
  drawList(false);
  drawList(true);
  drawStatus();
  if (!providersLoaded && !dirty && !saved.summaryRequest) info('未能读取中转站列表。', true);
}
function relayFinished(current, pending) {
  if (!pending.summaryRequest || current.summaryRequest || current.summaryStatus?.id !== pending.summaryRequest.id) return false;
  // The gateway only replaces the request with its result and retires old relay fields.
  const expected = { ...pending, summaryStatus: current.summaryStatus };
  delete expected.summaryRequest;
  if (!current.transport) {
    delete expected.transport;
    delete expected.legacyProvider;
  }
  return same(current, expected);
}
function showResult(current) {
  if (dirty) {
    saved = current;
    drawStatus();
    update();
  } else fill(current);
  const failed = current.summaryStatus.errors?.length > 0;
  const status = failed ? '部分中转站未完成，请查看提示。' : '转发配置已更新。';
  info(status + (dirty ? '当前修改尚未保存。' : ''), failed);
}
async function watchRelay(pending) {
  info('正在后台配置本机转发，可继续编辑。');
  let delay = 1000;
  while (saved === pending && loaded) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (saved !== pending || !loaded) return;
    if (busy) continue;
    let current;
    try { current = await readOptions(); }
    catch {
      if (saved === pending && !busy) info('暂时无法读取转发状态，请点击「重新读取」。', true);
      return;
    }
    if (busy) continue;
    if (saved !== pending) return;
    if (same(current, pending)) {
      delay = Math.min(delay + 500, 5000);
      continue;
    }
    if (relayFinished(current, pending)) showResult(current);
    else info('设置已在其他窗口更新，请重新读取。', true);
    return;
  }
}
async function reload() {
  if (busy) return;
  lock(true);
  try {
    await magpie.ready;
    fill(await readOptions());
    info('');
    if (saved.summaryRequest) void watchRelay(saved);
    void loadProviders();
  } catch { loaded = false; info('无法读取插件设置，请在 Magpie 中重新打开。', true); }
  finally { lock(false); }
}
async function save(event) {
  event.preventDefault();
  if (busy || !loaded) return;
  lock(true);
  try {
    const before = await readOptions();
    if (relayFinished(before, saved)) showResult(before);
    if (!same(before, saved)) return info('设置已在其他窗口更新，请重新读取后再保存。', true);
    let next;
    try { next = build(); } catch (error) { info(error.message, true); return; }
    info('正在保存…');
    await writeOptions(next);
    const current = await readOptions();
    if (relayFinished(current, next)) {
      dirty = false;
      return showResult(current);
    }
    if (!same(current, next)) return info('读取结果与保存内容不一致，请重新读取。', true);
    fill(current);
    if (current.summaryRequest) void watchRelay(current);
    else info('设置已保存。');
  } catch { info('保存结果未确认，请重新读取。', true); }
  finally { lock(false); }
}
function changed() { dirty = true; info('尚未保存'); update(); }
for (const button of sizeButtons) button.onclick = () => {
  size = button.dataset.size;
  changed();
  if (size === 'custom') $('custom').focus();
};
$('normalPicker').querySelector('input').oninput = () => drawList(false);
$('relayPicker').querySelector('input').oninput = () => drawList(true);
$('controls').onchange = event => {
  if (event.target.type === 'search') return;
  if (event.target === $('scope')) drawList(true);
  if (event.target === $('summaries') && relayOn() && scoped() && !targets.size) {
    targets = new Set(selected);
    drawList(true);
  }
  changed();
};
$('custom').oninput = changed;
$('timeout').oninput = changed;
$('restore').onclick = () => { $('summaries').checked = false; changed(); info('请保存设置以恢复直连。'); };
$('reload').onclick = reload;
$('save').onclick = save;
$('settings').addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.type !== 'search') {
    event.preventDefault();
    void save(event);
  }
});
if (window.magpie) {
  magpie.onVisibility?.(visible => { if (visible && loaded && !dirty && !busy) void reload(); });
  void reload();
} else info('请从 Magpie 的插件侧栏打开此页面。', true);
