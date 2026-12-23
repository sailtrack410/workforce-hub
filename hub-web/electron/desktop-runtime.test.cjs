const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Transfers } = require('./transfers.cjs');

async function runtime({ fakeTimers = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-runtime-'));
  const handlers = new Map(), shown = [], downloads = [], dispatches = [];
  let now = Date.now();
  class RuntimeDate extends Date { static now() { return now; } }
  const pendingTimers = new Map();
  const setRuntimeTimeout = fakeTimers ? (callback, delay, ...args) => {
    const id = {};
    pendingTimers.set(id, { callback, due: now + delay, args });
    return id;
  } : setTimeout;
  const clearRuntimeTimeout = fakeTimers ? (id) => pendingTimers.delete(id) : clearTimeout;
  const powerMonitor = new EventEmitter();
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: false,
    getPath: (name) => path.join(dir, name), setPath() {}, setName() {}, setAppUserModelId() {},
    dock: { setIcon() {} }, quit: () => { app.emit('before-quit'); },
    whenReady: () => ({ then: (callback) => { app.ready = callback(); return app.ready; } }),
  });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.focused = false; this.destroyed = false; this.urls = [];
      BrowserWindow.instances.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { session: { webRequest: { onCompleted() {} } }, getURL: () => 'http://127.0.0.1:5174', setWindowOpenHandler(handler) { this.openHandler = handler; }, downloadURL: (url, options) => { downloads.push(url); dispatches.push({ url, options }); }, send: (_event, route) => { this.route = route; } });
    }
    destroy() { this.close(); }
    loadURL(url) { if (url) this.urls.push(url); } show() { this.hidden = false; } hide() { this.hidden = true; } focus() { this.focused = true; } restore() {}
    close() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); }
    isDestroyed() { return this.destroyed; } isMinimized() { return false; } isFocused() { return this.focused; }
    getNormalBounds() { return { x: 45, y: 50, width: 1100, height: 760 }; } isMaximized() { return false; }
  }
  BrowserWindow.instances = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { shown.push(this); } close() { this.emit('close'); }
  }
  const session = new EventEmitter();
  let user = { userId: '1001', loginName: 'fixture-a', displayName: 'Fixture A' };
  let offline = false;
  session.fetch = async (url) => {
    if (String(url).endsWith('/api/employee/auth/me')) {
      if (offline) throw new Error('offline');
      return new Response(JSON.stringify({ code: 0, data: user }));
    }
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png', 'content-length': '4' } });
  };
  session.cookies = { get: async () => [], remove: async () => {} };
  const electron = { app, BrowserWindow, Notification, powerMonitor, session: { defaultSession: session }, ipcMain: { handle: (key, callback) => handlers.set(key, callback), on() {} },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }], getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [dir] }),
      showSaveDialog: async (_window, options) => ({ canceled: false, filePath: path.join(dir, path.basename(options.defaultPath)) }),
      showErrorBox: () => assert.fail('Unexpected dialog'),
    }, shell: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8'), {
    __dirname, process: { platform: 'darwin', env: {} }, console, setTimeout: setRuntimeTimeout, clearTimeout: clearRuntimeTimeout, setInterval, clearInterval, URL, URLSearchParams, Buffer, AbortController, AbortSignal, Date: RuntimeDate,
    require: (name) => name === 'electron' ? electron : name === './message-store.cjs' ? { MessageStore: class { close() {} } } : require(name),
  });
  await app.ready;
  const win = BrowserWindow.instances[0];
  return { dir, win, windows: BrowserWindow.instances, shown, downloads, dispatches, session, setUser: (value) => { user = value; }, setOffline: (value) => { offline = value; },
    resume: () => powerMonitor.emit('resume'),
    advanceBy: (milliseconds, runTimers = false) => {
      now += milliseconds;
      if (!runTimers) return;
      const due = [...pendingTimers].filter(([, timer]) => timer.due <= now);
      for (const [id, timer] of due) {
        if (pendingTimers.delete(id)) timer.callback(...timer.args);
      }
    },
    invoke: (key, ...values) => handlers.get(key)({ sender: win.webContents }, ...values),
    invokeAs: (sender, key, ...values) => handlers.get(key)({ sender }, ...values),
    cleanup: () => { app.emit('before-quit'); app.emit('will-quit'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function downloadItem(url, filename, options = {}) {
  const item = new EventEmitter(); item.bytes = 0; item.paused = false; item.cancelled = false;
  Object.assign(item, {
    getFilename: () => filename,
    getURLChain: () => [new URL(url, 'http://127.0.0.1:5174').href],
    getURL: () => new URL(url, 'http://127.0.0.1:5174').href,
    setSavePath: value => { item.target = value; },
    getSavePath: () => item.target,
    getTotalBytes: () => options.totalBytes ?? 100,
    getReceivedBytes: () => item.bytes,
    isPaused: () => item.paused,
    canResume: () => options.canResume ?? true,
    pause: () => { item.paused = true; },
    resume: () => { item.paused = false; },
    cancel: () => { item.cancelled = true; if (options.onCancel) options.onCancel(item); else item.emit('done', {}, 'cancelled'); },
  });
  return item;
}

test('主进程通知执行预览隐私、声音、免打扰、关闭与去重策略，点击可导航', async () => {
  const r = await runtime();
  try {
    const n = { id: 'm:1', title: '敏感标题', body: '敏感正文', route: '/messages/123' };
    r.invoke('settings:update', { messagePreview: false, notificationSound: true });
    assert.equal(r.invoke('desktop:notify', n), true);
    assert.equal(r.shown[0].options.title, 'workforce');
    assert.equal(r.shown[0].options.body, '你收到一条新通知');
    assert.equal(r.shown[0].options.silent, false);
    assert.equal(r.invoke('desktop:notify', n), false);
    r.invoke('settings:update', { dndEnabled: true, dndStart: '00:00', dndEnd: '00:00' });
    assert.equal(r.invoke('desktop:notify', { ...n, id: 'm:2' }), false);
    r.invoke('settings:update', { dndEnabled: false, desktopNotifications: false });
    assert.equal(r.invoke('desktop:notify', { ...n, id: 'm:3' }), false);
    r.invoke('settings:update', { desktopNotifications: true, messagePreview: true, notificationSound: false });
    assert.equal(r.invoke('desktop:notify', { ...n, id: 'm:4' }), true);
    assert.equal(r.shown[1].options.body, n.body);
    assert.equal(r.shown[1].options.silent, true);
    r.shown[1].emit('click');
    assert.equal(r.win.route, '/messages/123');
    assert.equal(r.invoke('desktop:notify', { ...n, id: 'm:5' }), false);
    r.win.focused = false;
    assert.throws(() => r.invoke('desktop:notify', { ...n, route: 'https://external.test' }), /跳转/);
    r.invoke('desktop:dismiss-notifications');
    assert.equal(r.invoke('desktop:notify', n), true);
  } finally { r.cleanup(); }
});

test('缓存身份由主进程核实，切换账号拒绝旧上下文，退出后离线不能恢复账号', async () => {
  const r = await runtime();
  try {
    await r.invoke('cache:bind-account'); const first = await r.invoke('cache:context');
    r.invoke('cache:put', first, '/api/employee/personal-todos', [{ title: 'A private' }]);
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account'); const second = await r.invoke('cache:context');
    assert.notEqual(first, second);
    assert.throws(() => r.invoke('cache:get', first, '/api/employee/personal-todos'), /账号已切换/);
    assert.equal(r.invoke('cache:get', second, '/api/employee/personal-todos'), null);
    r.setUser({ userId: '1001', displayName: 'Fixture A' }); await r.invoke('cache:bind-account');
    const third = await r.invoke('cache:context');
    assert.equal(r.invoke('cache:get', third, '/api/employee/personal-todos').value[0].title, 'A private');
    r.setOffline(true);
    assert.equal((await r.invoke('cache:bind-account')).offline, true);
    await r.invoke('cache:logout');
    assert.equal(await r.invoke('cache:bind-account'), null);
    assert.equal(await r.invoke('cache:context'), null);
  } finally { r.cleanup(); }
});

test('Review01 旧会话的重试迟到时，不能分配给新账号或写入新账号的传输中心', async () => {
  const r = await runtime();
  try {
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstURL = '/api/employee/files/download/DL201';
    const nextURL = '/api/employee/files/download/DL202';
    const meta = { attachmentRefId: '801' };
    await r.invoke('desktop:download', firstURL, meta);
    const first = downloadItem(r.downloads.at(-1), 'fixture-a.txt');
    r.session.emit('will-download', {}, first);
    first.emit('done', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    assert.equal(failed.status, 'failed');
    await r.invoke('desktop:download', nextURL, { ...meta, retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    await r.invoke('cache:logout');
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');
    const secondCtx = await r.invoke('cache:context');
    const late = downloadItem(retryDispatch, 'fixture-a.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    const result = {
      cancelled: late.cancelled, pathAssigned: !!late.target,
      rows: r.invoke('downloads:list', secondCtx).map(row => [row.fileName, row.status]),
    };
    assert.deepEqual(result, { cancelled: true, pathAssigned: false, rows: [] });
  } finally { r.cleanup(); }
});

test('原生目录选择写入配置，实际下载事件使用该目录，后台关闭保留窗口', async () => {
  const r = await runtime();
  try {
    assert.equal((await r.invoke('settings:choose-download-directory')).downloadDirectory, r.dir);
    await r.invoke('cache:bind-account'); const context = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/fixture');
    const firstDispatch = r.downloads.at(-1);
    const firstUrl = new URL(firstDispatch);
    assert.equal(firstUrl.origin + firstUrl.pathname + firstUrl.search, 'http://127.0.0.1:5174/api/employee/files/download/fixture');
    await assert.rejects(r.invoke('desktop:download', 'file:///etc/passwd'), /下载地址/);
    assert.throws(() => r.invoke('settings:update', { windowState: {} }), /不可修改/);
    assert.throws(() => r.invoke('settings:update', { launchAtLogin: true }), /安装版/);
    await r.invoke('desktop:download', '/api/employee/files/download/fixture');
    const secondDispatch = r.downloads.at(-1);
    const first = new EventEmitter(); Object.assign(first, { getFilename: () => 'report.txt', setSavePath: (value) => { first.target = value; } });
    const second = new EventEmitter(); Object.assign(second, { getFilename: () => 'report.txt', setSavePath: (value) => { second.target = value; } });
    Object.assign(first, { getURLChain: () => [firstDispatch], getURL: () => firstDispatch, getSavePath: () => first.target, getTotalBytes: () => 100, getReceivedBytes: () => 25, isPaused: () => false, cancel: () => first.emit('done', {}, 'cancelled') });
    Object.assign(second, { getURLChain: () => [secondDispatch], getURL: () => secondDispatch, getSavePath: () => second.target, getTotalBytes: () => 100, getReceivedBytes: () => 25, isPaused: () => false, cancel: () => second.emit('done', {}, 'cancelled') });
    r.session.emit('will-download', {}, first); r.session.emit('will-download', {}, second);
    assert.equal(first.target, path.join(r.dir, 'report.txt'));
    assert.equal(second.target, path.join(r.dir, 'report (1).txt'));
    assert.equal(r.invoke('downloads:list', context).length, 2);
    assert.equal(r.invoke('transfers:list', context).length, 0);
    r.invoke('settings:update', { closeBehavior: 'background' });
    let prevented = false;
    r.win.emit('close', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true); assert.equal(r.win.hidden, true);
    assert.equal(r.invoke('settings:get').windowState.width, 1100);
  } finally { r.cleanup(); }
});

test('Review02 旧重试 IPC 已返回、will-download 未到时，再次点击不得重复派发下载', async () => {
  const r = await runtime();
  try {
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL211';
    await r.invoke('desktop:download', url, { attachmentRefId: '802' });
    const item = downloadItem(r.downloads.at(-1), 'one.txt');
    r.session.emit('will-download', {}, item);
    item.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    const metadata = { attachmentRefId: '802', retryOf: failed.id };
    const before = r.downloads.length;
    await r.invoke('desktop:download', '/api/employee/files/download/DL212', metadata);
    assert.equal(r.downloads.length, before + 1);
    await Promise.allSettled([r.invoke('desktop:download', '/api/employee/files/download/DL213', metadata)]);
    assert.equal(r.downloads.length - before, 1, '同一条失败记录只允许一笔在途重试');
  } finally { r.cleanup(); }
});

test('下载中断后延迟重试先结束旧任务并复用原文件名，旧回调不改变新任务路径', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account'); const context = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1', { attachmentRefId: '9007199254740993' });
    const first = downloadItem(r.downloads.at(-1), 'drive-retry.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', context)[0];
    assert.equal(failed.status, 'failed');
    r.advanceBy(6500);
    await r.invoke('desktop:download', '/api/employee/files/download/DL2', { attachmentRefId: '9007199254740993', retryOf: failed.id });
    const second = downloadItem(r.downloads.at(-1), 'drive-retry.txt');
    r.session.emit('will-download', {}, second);
    assert.deepEqual({ cancelled: first.cancelled, target: second.target }, { cancelled: true, target: path.join(r.dir, 'drive-retry.txt') });
    const active = r.invoke('downloads:list', context).find(row => row.savePath === second.target);
    assert.equal(active.status, 'pending');
    first.emit('updated', {}, 'progressing');
    assert.equal(r.invoke('downloads:list', context).find(row => row.id === active.id).status, 'pending');
    second.emit('updated', {}, 'progressing'); second.emit('done', {}, 'completed');
    assert.equal(r.invoke('downloads:list', context).find(row => row.id === active.id).status, 'done');
  } finally { r.cleanup(); }
});

test('已有同名文件、并行同名下载、暂停和取消均安全避让且不改写原文件', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account'); const context = await r.invoke('cache:context');
    const original = path.join(r.dir, 'report.txt'); fs.writeFileSync(original, 'keep');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1');
    const first = downloadItem(r.downloads.at(-1), 'report.txt');
    r.session.emit('will-download', {}, first);
    assert.equal(first.target, path.join(r.dir, 'report (1).txt'));
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    r.invoke('downloads:control', context, r.invoke('downloads:list', context).find(row => row.savePath === first.target).id, 'pause');
    await r.invoke('desktop:download', '/api/employee/files/download/DL2');
    const second = downloadItem(r.downloads.at(-1), 'report.txt');
    r.session.emit('will-download', {}, second);
    assert.equal(second.target, path.join(r.dir, 'report (2).txt'));
    first.emit('done', {}, 'completed'); second.emit('done', {}, 'completed');
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    await r.invoke('desktop:download', '/api/employee/files/download/DL3');
    const cancelled = downloadItem(r.downloads.at(-1), 'partial.txt');
    r.session.emit('will-download', {}, cancelled);
    const cancelledId = r.invoke('downloads:list', context).find(row => row.savePath === cancelled.target).id;
    r.invoke('downloads:control', context, cancelledId, 'cancel');
    await r.invoke('desktop:download', '/api/employee/files/download/DL4');
    const afterCancel = downloadItem(r.downloads.at(-1), 'partial.txt');
    r.session.emit('will-download', {}, afterCancel);
    assert.equal(afterCancel.target, path.join(r.dir, 'partial.txt'));
    afterCancel.emit('done', {}, 'cancelled');
  } finally { r.cleanup(); }
});

test('Review04 已显示失败且尚未 done 的下载，退出重登同账号后仍可重试', async () => {
  const r = await runtime();
  try {
    await r.invoke('cache:bind-account');
    const initial = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL241';
    await r.invoke('desktop:download', url, { attachmentRefId: '804' });
    const first = downloadItem(r.downloads.at(-1), 'interrupted.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [row] = r.invoke('downloads:list', initial);
    assert.equal(row.status, 'failed');
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const after = r.invoke('downloads:list', ctx).find(x => x.id === row.id);
    assert.equal(after?.status, 'failed', '退出时的资源回收不等同于用户主动取消失败任务');
    await r.invoke('desktop:download', '/api/employee/files/download/DL242', { attachmentRefId: '804', retryOf: row.id });
  } finally { r.cleanup(); }
});

test('下载重试沿用同一任务记录，启动失败保留失败项，成功后记录实际路径且不跨账号写回', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account'); const context = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1', { attachmentRefId: '9007199254740993' });
    const first = downloadItem(r.downloads.at(-1), 'drive-retry.txt');
    r.session.emit('will-download', {}, first); first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', context)[0];
    assert.equal(failed.status, 'failed');
    const before = r.downloads.length;
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/DLX', { attachmentRefId: '9007199254740993', retryOf: 'missing-task' }), /下载任务/);
    assert.equal(r.downloads.length, before);
    const originalDownloadUrl = r.win.webContents.downloadURL;
    r.win.webContents.downloadURL = () => { throw new Error('IPC 启动失败'); };
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/DL-ERR', { attachmentRefId: '9007199254740993', retryOf: failed.id }), /IPC 启动失败/);
    r.win.webContents.downloadURL = originalDownloadUrl;
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status]), [[failed.id, 'failed']]);
    await r.invoke('desktop:download', '/api/employee/files/download/DL2', { attachmentRefId: '9007199254740993', retryOf: failed.id });
    const second = downloadItem(r.downloads.at(-1), 'drive-retry.txt');
    r.session.emit('will-download', {}, second);
    assert.equal(second.target, path.join(r.dir, 'drive-retry.txt'));
    second.emit('updated', {}, 'interrupted');
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status, row.retryCount]), [[failed.id, 'failed', 1]]);
    fs.writeFileSync(path.join(r.dir, 'drive-retry.txt'), 'existing');
    await r.invoke('desktop:download', '/api/employee/files/download/DL3', { attachmentRefId: '9007199254740993', retryOf: failed.id });
    const third = downloadItem(r.downloads.at(-1), 'drive-retry.txt');
    r.session.emit('will-download', {}, third);
    assert.equal(third.target, path.join(r.dir, 'drive-retry (1).txt'));
    assert.equal(fs.readFileSync(path.join(r.dir, 'drive-retry.txt'), 'utf8'), 'existing');
    third.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status, row.savePath, row.retryCount]), [[failed.id, 'done', third.target, 2]]);
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account'); const other = await r.invoke('cache:context');
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/DL4', { attachmentRefId: '9007199254740993', retryOf: failed.id }), /下载任务/);
    assert.deepEqual(r.invoke('downloads:list', other), []);
    r.setUser({ userId: '1001', loginName: 'fixture-a', displayName: 'Fixture A' });
    await r.invoke('cache:bind-account'); const again = await r.invoke('cache:context');
    assert.deepEqual(r.invoke('downloads:list', again).map(row => [row.id, row.status]), [[failed.id, 'done']]);
  } finally { r.cleanup(); }
});

test('内联头像回退原图只写原图缓存，真正的缩略图和其他媒体仍使用各自的键', async () => {
  const r = await runtime();
  try {
    await r.invoke('cache:bind-account');
    const context = await r.invoke('cache:context');
    const media = (...args) => r.invoke('media:get', context, ...args);
    const avatar = 'avatar:9007199254740993';
    const url = '/api/employee/files/download/sample';
    const thumb = avatar + ':THUMB';
    const fetch = r.session.fetch;
    r.session.fetch = async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/webp', 'X-Workforce-Avatar-Variant': 'ORIGINAL' },
    });
    const original = await media(thumb, url, true);
    assert.match(original, /^data:image\/webp;base64,/);
    assert.equal(await media(thumb), null);
    assert.equal(await media(avatar), original);
    await media('chat:23:THUMB', url, true);
    assert.equal(await media('chat:23:THUMB'), original);
    assert.equal(await media('chat:23'), null);
    r.session.fetch = fetch;
    const small = await media(thumb, url, true);
    assert.match(small, /^data:image\/png;base64,/);
    assert.equal(await media(thumb), small);
    assert.equal(await media(avatar), original);
  } finally { r.cleanup(); }
});

test('媒体桥仅在调用方明确请求时返回 404，权限拒绝和网络故障不能冒充缺图', async () => {
  const r = await runtime();
  try {
    let bridge;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8'), {
      process: { platform: 'darwin', env: {} },
      require: () => ({
        contextBridge: { exposeInMainWorld: (_, api) => { bridge = api; } },
        ipcRenderer: { invoke: r.invoke },
      }),
    });
    await bridge.bindCacheAccount();
    const context = await bridge.cacheContext();
    const key = 'avatar:3:THUMB';
    const url = '/api/employee/files/download/DL3';
    assert.equal(await bridge.media(context, key), null);
    assert.match(await bridge.media(context, key, url, true), /^data:image\/png;base64,/);
    r.session.fetch = async () => new Response(null, { status: 404 });
    assert.equal(await bridge.media(context, key, url, true), 404);
    assert.equal(await bridge.media(context, key), null);
    assert.equal(await bridge.media(context, key, url), null);
    for (const status of [401, 403, 410, 503]) {
      r.session.fetch = async () => new Response(null, { status });
      assert.equal(await bridge.media(context, key, url, true), null);
    }
    r.session.fetch = async () => { throw new Error('offline'); };
    assert.equal(await bridge.media(context, key, url, true), null);
  } finally { r.cleanup(); }
});

test('图片查看独立窗口加载静态入口与初始清单，可左右切换并读写本地媒体', async () => {
  const r = await runtime();
  try {
    const payload = {
      conversationId: '1', index: 1,
      images: [
        { messageId: '2', attachmentRefId: '3', fileName: '图 1.png', fileSize: 819435 },
        { messageId: '4', attachmentRefId: '5', fileName: '团建合影.jpg', fileSize: 3355443 },
      ],
    };
    assert.equal(await r.invoke('image-viewer:open', payload), true);
    assert.equal(r.windows.length, 2);
    const viewer = r.windows[1];
    assert.equal(viewer.options.backgroundColor, '#14171c');
    assert.equal(viewer.options.minWidth, 480);
    assert.equal(viewer.options.titleBarStyle, 'hiddenInset');
    assert.equal(viewer.options.webPreferences.contextIsolation, true);
    assert.equal(viewer.urls[0], 'http://127.0.0.1:5174/image-viewer.html');
    const initial = await r.invokeAs(viewer.webContents, 'image-viewer:initial');
    assert.deepEqual(JSON.parse(JSON.stringify(initial)), payload);
    await assert.rejects(() => r.invoke('image-viewer:open', { ...payload, images: [{ messageId: 'x', attachmentRefId: '3', fileName: 'a' }] }), /图片参数无效/);
    await assert.rejects(() => r.invoke('image-viewer:open', { ...payload, images: [] }), /图片参数无效/);
    await r.invoke('image-viewer:open', {
      conversationId: '1', index: 0,
      images: [{ messageId: '9', attachmentRefId: '10', fileName: '下一张.png' }],
    });
    assert.equal(r.windows.length, 2);
    assert.equal(viewer.urls[1], 'http://127.0.0.1:5174/image-viewer.html');
    const reused = await r.invokeAs(viewer.webContents, 'image-viewer:initial');
    assert.equal(reused.images[0].attachmentRefId, '10');
    assert.equal(reused.index, 0);
    assert.throws(() => r.invoke('image-viewer:initial'), /调用来源无效/);

    const asViewer = (key, ...values) => r.invokeAs(viewer.webContents, key, ...values);
    await r.invoke('cache:bind-account');
    const context = await asViewer('cache:context');
    assert.ok(context);
    const media = await asViewer('media:get', context, 'im:1:2:3:THUMB', 'http://127.0.0.1:5174/api/employee/im/attachments/download/DL1');
    assert.equal(media, 'data:image/png;base64,iVBORw==');
    assert.throws(() => r.invoke('image-viewer:save', { fileName: 'a.png', dataUrl: 'data:image/png;base64,iVBORw==' }), /调用来源无效/);
    const saved = await asViewer('image-viewer:save', { fileName: '团建合影.png', dataUrl: 'data:image/png;base64,iVBORw==' });
    assert.equal(saved.saved, true);
    assert.equal(path.basename(saved.path), '团建合影.png');
    assert.deepEqual([...fs.readFileSync(saved.path)], [137, 80, 78, 71]);
    await assert.rejects(() => asViewer('image-viewer:save', { fileName: 'a.png', dataUrl: 'not-an-image' }), /图片数据无效/);
    const originalBytes = new Uint8Array(16 * 1024 * 1024);
    originalBytes[0] = 137; originalBytes[originalBytes.length - 1] = 71;
    const originalFetch = r.session.fetch;
    r.session.fetch = (url, options) => String(url).endsWith('/IMDL10')
      ? Promise.resolve(new Response(originalBytes, { status: 200, headers: { 'content-type': 'image/png' } }))
      : originalFetch(url, options);
    const original = await asViewer('image-viewer:save-original', {
      fileName: '原始合影.png', url: '/api/employee/im/attachments/download/IMDL10',
    });
    assert.equal(original.saved, true);
    assert.equal(path.basename(original.path), '原始合影.png');
    assert.deepEqual(fs.readFileSync(original.path), Buffer.from(originalBytes));
    assert.equal(fs.readdirSync(r.dir).some((item) => item.endsWith('.part')), false);
    await assert.rejects(() => asViewer('image-viewer:save-original', {
      fileName: 'a.png', url: 'https://example.com/api/employee/im/attachments/download/IMDL10',
    }), /图片地址无效/);
    assert.throws(() => r.invoke('image-viewer:save-original', {}), /调用来源无效/);
    await r.invoke('cache:logout');

    assert.equal(viewer.destroyed, true);
    await r.invoke('image-viewer:open', payload);
    assert.equal(r.windows.length, 3);
  } finally { r.cleanup(); }
});


test('账号重新绑定关闭旧看图窗口，并立即中止旧账号未完成的请求', async () => {
  const r = await runtime();
  try {
    const first = { conversationId: '1', index: 0, images: [{ messageId: '2', attachmentRefId: '3', fileName: '旧账号.png' }] };
    await r.invoke('image-viewer:open', first);
    const old = r.windows[1];
    const asOld = (key, ...values) => r.invokeAs(old.webContents, key, ...values);
    const context = await asOld('cache:context');
    const originalFetch = r.session.fetch;
    const signals = [];
    let startRequests;
    const requestBarrier = new Promise((resolve) => { startRequests = resolve; });
    r.session.fetch = (url, opts) => {
      if (!String(url).includes('/attachments/download/IMDL')) return originalFetch(url, opts);
      return new Promise((_resolve, reject) => {
        signals.push(opts.signal);
        opts.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
        if (signals.length === 2) startRequests();
      });
    };
    const media = asOld('media:get', context, 'im:1:2:3:PREVIEW', '/api/employee/im/attachments/download/IMDL11');
    const save = asOld('image-viewer:save-original', { fileName: '旧账号.png', url: '/api/employee/im/attachments/download/IMDL12' });
    const settled = Promise.allSettled([media, save]);
    await requestBarrier;
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');

    assert.equal(old.destroyed, true);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.deepEqual((await settled).map((result) => result.status), ['fulfilled', 'rejected']);
    assert.equal(await media, null);
    assert.equal(fs.existsSync(path.join(r.dir, '旧账号.png')), false);
    assert.throws(() => asOld('image-viewer:initial'), /调用来源无效/);
    assert.notEqual(await r.invoke('cache:context'), context);
    const second = { conversationId: '7', index: 0, images: [{ messageId: '8', attachmentRefId: '9', fileName: '新账号.png' }] };
    await r.invoke('image-viewer:open', second);
    const replacement = r.windows[2];
    await r.invoke('cache:bind-account');
    assert.equal(replacement.destroyed, false);
    assert.deepEqual(JSON.parse(JSON.stringify(await r.invokeAs(replacement.webContents, 'image-viewer:initial'))), second);
  } finally { r.cleanup(); }
});


test('后端不可用仅保留有效的离线查看，离线会话过期撤销上下文并断开请求', { timeout: 3000 }, async () => {
  const r = await runtime();
  try {
    const payload = { conversationId: '1', index: 0, images: [{ messageId: '2', attachmentRefId: '3', fileName: 'fixture.png' }] };
    await r.invoke('image-viewer:open', payload);
    const viewer = r.windows[1];
    const asViewer = (key, ...values) => r.invokeAs(viewer.webContents, key, ...values);
    const context = await asViewer('cache:context');
    const originalFetch = r.session.fetch;
    let requestStarted;
    const started = new Promise((resolve) => { requestStarted = resolve; });
    let signal;
    r.session.fetch = (url, opts) => {
      if (String(url).endsWith('/api/employee/auth/me')) return Promise.resolve(new Response(null, { status: 503 }));
      if (String(url).endsWith('/IMDL13')) {
        return new Promise((_resolve, reject) => {
          signal = opts.signal;
          signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
          requestStarted();
        });
      }
      return originalFetch(url, opts);
    };
    const pending = asViewer('media:get', context, 'im:1:2:3:PREVIEW', '/api/employee/im/attachments/download/IMDL13');
    await started;

    const unexpired = await r.invoke('cache:bind-account');
    assert.equal(unexpired.offline, true);
    assert.equal(unexpired.user.userId, '1001');
    assert.equal(viewer.destroyed, false);
    assert.equal(signal.aborted, false);
    assert.equal(await asViewer('cache:context'), context);
    r.advanceBy(7 * 24 * 60 * 60 * 1000 + 1000);

    assert.equal(await r.invoke('cache:bind-account'), null);
    assert.equal(viewer.destroyed, true);
    assert.equal(signal.aborted, true);
    assert.equal(await pending, null);
    assert.equal(await r.invoke('cache:context'), null);
    assert.throws(() => asViewer('image-viewer:initial'), /调用来源无效/);
    assert.throws(() => r.invoke('cache:get', context, '/api/employee/personal-todos'), /账号已切换/);
    await assert.rejects(() => r.invoke('image-viewer:open', payload), /账号已切换/);
  } finally { r.cleanup(); }
});


const OFFLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const viewerFixture = { conversationId: '1', index: 0, images: [{ messageId: '2', attachmentRefId: '3', fileName: 'fixture.png' }] };

for (const trigger of ['定时到期', '休眠恢复', 'IPC 兜底']) {
  test(trigger + '在不重新绑定的情况下撤销离线查看和在途请求', { timeout: 3000 }, async () => {
    const r = await runtime({ fakeTimers: true });
    try {
      await r.invoke('image-viewer:open', viewerFixture);
      const viewer = r.windows[1];
      const asViewer = (key, ...values) => r.invokeAs(viewer.webContents, key, ...values);
      const context = await asViewer('cache:context');
      const originalFetch = r.session.fetch;
      let signal;
      r.session.fetch = (url, opts) => {
        if (!String(url).endsWith('/IMDL14')) return originalFetch(url, opts);
        return new Promise((_resolve, reject) => {
          signal = opts.signal;
          signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
        });
      };
      const pending = asViewer('media:get', context, 'im:1:2:3:PREVIEW', '/api/employee/im/attachments/download/IMDL14');
      r.setOffline(true);
      assert.equal((await r.invoke('cache:bind-account')).offline, true);
      r.advanceBy(OFFLINE_MAX_AGE_MS - 1, true);
      assert.equal(viewer.destroyed, false);
      assert.equal(signal.aborted, false);
      assert.equal(await asViewer('cache:context'), context);
      r.advanceBy(1, trigger === '定时到期');
      if (trigger === '休眠恢复') r.resume();
      if (trigger === 'IPC 兜底') assert.throws(() => asViewer('image-viewer:initial'), /调用来源无效/);

      assert.equal(viewer.destroyed, true);
      assert.equal(signal.aborted, true);
      assert.equal(await pending, null);
      assert.equal(await r.invoke('cache:context'), null);
      assert.throws(() => r.invoke('cache:get', context, '/api/employee/personal-todos'), /账号已切换/);
    } finally { r.cleanup(); }
  });
}

test('重新在线核验后旧离线定时器不会清理账号或窗口', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('image-viewer:open', viewerFixture);
    const viewer = r.windows[1];
    const context = await r.invoke('cache:context');
    r.setOffline(true);
    assert.equal((await r.invoke('cache:bind-account')).offline, true);
    r.advanceBy(OFFLINE_MAX_AGE_MS - 10, true);
    r.setOffline(false);
    assert.equal((await r.invoke('cache:bind-account')).offline, false);
    r.advanceBy(1000, true);
    r.resume();

    assert.equal(viewer.destroyed, false);
    assert.equal(await r.invoke('cache:context'), context);
    assert.deepEqual(JSON.parse(JSON.stringify(await r.invokeAs(viewer.webContents, 'image-viewer:initial'))), viewerFixture);
  } finally { r.cleanup(); }
});


test('正常业务离线及恢复提示都用实际 auth/me 绑定，恢复后不被旧截止时间关窗', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('image-viewer:open', viewerFixture);
    const viewer = r.windows[1];
    const context = await r.invoke('cache:context');
    const originalFetch = r.session.fetch;
    let down = true;
    const auth = [];
    r.session.fetch = (url, opts) => {
      if (!String(url).endsWith('/api/employee/auth/me')) return originalFetch(url, opts);
      auth.push({ down, credentials: opts.credentials });
      return down ? Promise.resolve(new Response(null, { status: 503 })) : originalFetch(url, opts);
    };

    assert.equal((await r.invoke('reminders:check', context, true)).offline, true);
    assert.equal(viewer.destroyed, false);
    r.advanceBy(OFFLINE_MAX_AGE_MS - 10, true);
    down = false;
    assert.equal((await r.invoke('reminders:check', context, false)).offline, false);
    r.advanceBy(1000, true);
    r.resume();

    assert.deepEqual(auth, [{ down: true, credentials: 'include' }, { down: false, credentials: 'include' }]);
    assert.equal(viewer.destroyed, false);
    assert.equal(await r.invoke('cache:context'), context);
  } finally { r.cleanup(); }
});

test('先在线再收到业务离线提示后，没有手工绑定也会到期清理', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('image-viewer:open', viewerFixture);
    const viewer = r.windows[1];
    const context = await r.invoke('cache:context');
    r.setOffline(true);
    assert.equal((await r.invoke('reminders:check', context, true)).offline, true);
    r.advanceBy(OFFLINE_MAX_AGE_MS, true);
    assert.equal(viewer.destroyed, true);
    assert.equal(await r.invoke('cache:context'), null);
  } finally { r.cleanup(); }
});

test('后台联网核验收到旧 401 不会清理已经换绑的新登录账号', async () => {
  const r = await runtime();
  try {
    await r.invoke('image-viewer:open', viewerFixture);
    const originalFetch = r.session.fetch;
    let finish;
    let oldSignal;
    r.session.fetch = (url, opts) => {
      oldSignal = opts.signal;
      return new Promise((resolve) => { finish = resolve; });
    };
    const oldCheck = r.invoke('cache:connectivity', '1001', 'fixture-a', false, true);
    assert.ok(finish);
    r.setUser({ userId: '1002', loginName: 'fixture-b', displayName: 'Fixture B' });
    r.session.fetch = originalFetch;
    assert.equal((await r.invoke('cache:bind-account')).user.userId, '1002');
    const context = await r.invoke('cache:context');
    assert.equal(oldSignal.aborted, true);
    finish(new Response(null, { status: 401 }));

    assert.equal(await oldCheck, undefined);
    assert.equal(await r.invoke('cache:context'), context);
    assert.equal(await r.invoke('cache:connectivity', '1001', 'fixture-a', false, true), null);
  } finally { r.cleanup(); }
});

test('后台联网核验不会将同一用户名下另一租户附着到现有窗口', async () => {
  const r = await runtime();
  try {
    await r.invoke('image-viewer:open', viewerFixture);
    r.setUser({ userId: '1001', loginName: 'fixture-a', tenantId: 'another-tenant', displayName: 'Fixture A' });
    assert.equal(await r.invoke('cache:connectivity', '1001', 'fixture-a', false, true), null);
    assert.equal(r.windows[1].destroyed, true);
    assert.equal(await r.invoke('cache:context'), null);
  } finally { r.cleanup(); }
});

test('直接切换账号和同账号重登后丢弃迟到下载，新账号同名与合法无待关联下载正常', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const staleDirect = '/api/employee/files/download/DL301';
    await r.invoke('desktop:download', staleDirect, { attachmentRefId: '901' });
    const directDispatch = r.downloads.at(-1);
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');
    const contextB = await r.invoke('cache:context');
    const directLate = downloadItem(directDispatch, 'same.txt');
    r.session.emit('will-download', {}, directLate);
    assert.deepEqual({ cancelled: directLate.cancelled, target: directLate.target, rows: r.invoke('downloads:list', contextB) }, { cancelled: true, target: undefined, rows: [] });
    const staleRelogin = '/api/employee/files/download/DL302';
    await r.invoke('desktop:download', staleRelogin, { attachmentRefId: '902' });
    const reloginDispatch = r.downloads.at(-1);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const reloginCtx = await r.invoke('cache:context');
    const reloginLate = downloadItem(reloginDispatch, 'same.txt');
    r.session.emit('will-download', {}, reloginLate);
    assert.deepEqual({ cancelled: reloginLate.cancelled, target: reloginLate.target, rows: r.invoke('downloads:list', reloginCtx) }, { cancelled: true, target: undefined, rows: [] });
    const normalUrl = '/api/employee/files/download/DL303';
    await r.invoke('desktop:download', normalUrl, { attachmentRefId: '903' });
    const normal = downloadItem(r.downloads.at(-1), 'same.txt');
    r.session.emit('will-download', {}, normal);
    assert.equal(normal.target, path.join(r.dir, 'same.txt'));
    normal.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.fileName, row.status, row.savePath]), [['same.txt', 'done', path.join(r.dir, 'same.txt')]]);
    const legacy = downloadItem('/api/employee/files/download/legacy.txt', 'legacy.txt');
    r.session.emit('will-download', {}, legacy);
    assert.equal(legacy.target, path.join(r.dir, 'legacy.txt'));
    legacy.emit('done', {}, 'completed');
    assert.equal(r.invoke('downloads:list', reloginCtx).length, 2);
  } finally { r.cleanup(); }
});

test('等待下载响应超时后释放重试占用并丢弃迟到事件，期间标记启动中且不阻塞其他下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const context = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL311';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '811' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', context)[0];
    assert.equal(failed.status, 'failed');
    const retryUrl = '/api/employee/files/download/DL312';
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '811', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    assert.equal(first.cancelled, true);
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status]), [[failed.id, 'starting']]);
    const otherUrl = '/api/employee/files/download/DL313';
    await r.invoke('desktop:download', otherUrl, { attachmentRefId: '812' });
    const other = downloadItem(r.downloads.at(-1), 'other.txt');
    r.session.emit('will-download', {}, other);
    assert.equal(other.target, path.join(r.dir, 'other.txt'));
    other.emit('done', {}, 'completed');
    r.advanceBy(15_000, true);
    const timeoutRows = r.invoke('downloads:list', context);
    assert.deepEqual(timeoutRows.map(row => [row.fileName, row.status]).sort(), [['other.txt', 'done'], ['slow.txt', 'failed']]);
    const late = downloadItem(retryDispatch, 'slow.txt');
    r.session.emit('will-download', {}, late);
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.fileName, row.status]).sort(), [['other.txt', 'done'], ['slow.txt', 'failed']]);
    const manualUrl = '/api/employee/files/download/DL314';
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '811', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, manual);
    assert.equal(manual.target, path.join(r.dir, 'slow.txt'));
    manual.emit('done', {}, 'completed');
    const final = r.invoke('downloads:list', context).find(row => row.id === failed.id);
    assert.deepEqual([final.status, final.savePath], ['done', path.join(r.dir, 'slow.txt')]);
  } finally { r.cleanup(); }
});

test('失败任务退出切换其他账号再返回原账号仍可重试，迟到旧回调不影响新结果', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    await r.invoke('desktop:download', '/api/employee/files/download/DL321', { attachmentRefId: '821' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const initial = await r.invoke('cache:context');
    const [failed] = r.invoke('downloads:list', initial);
    assert.equal(failed.status, 'failed');
    await r.invoke('cache:logout');
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');
    const contextB = await r.invoke('cache:context');
    assert.deepEqual(r.invoke('downloads:list', contextB), []);
    await r.invoke('cache:logout');
    r.setUser({ userId: '1001', loginName: 'fixture-a', displayName: 'Fixture A' });
    await r.invoke('cache:bind-account');
    const contextA = await r.invoke('cache:context');
    assert.deepEqual(r.invoke('downloads:list', contextA).map(row => [row.id, row.status]), [[failed.id, 'failed']]);
    const retryUrl = '/api/employee/files/download/DL322';
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '821', retryOf: failed.id });
    const second = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, second);
    assert.equal(second.target, path.join(r.dir, 'slow.txt'));
    second.emit('done', {}, 'completed');
    first.emit('updated', {}, 'progressing');
    const done = r.invoke('downloads:list', contextA);
    assert.deepEqual(done.map(row => [row.id, row.status, row.savePath]), [[failed.id, 'done', path.join(r.dir, 'slow.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewB3 受理的批量下载超过等待表容量后，首个请求仍应保留可重试的附件标识', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstURL = '/api/employee/files/download/DL401';
    await r.invoke('desktop:download', firstURL, { attachmentRefId: '401' });
    const firstDispatch = r.downloads.at(-1);
    r.advanceBy(1);
    for (let n = 0; n < 201; n++) {
      try { await r.invoke('desktop:download', '/api/employee/files/download/DL' + (500 + n), { attachmentRefId: String(500 + n) }); }
      catch (e) { assert.match(e.message, /等候|等待|稍后|任务过多|繁忙|上限/); break; }
    }
    const first = downloadItem(firstDispatch, 'first.txt');
    r.session.emit('will-download', {}, first);
    first.emit('done', {}, 'interrupted');
    const [row] = r.invoke('downloads:list', ctx);
    assert.deepEqual({ status: row?.status, ref: row?.attachmentRefId }, { status: 'failed', ref: '401' });
  } finally { r.cleanup(); }
});

test('ReviewB3 旧重试超时后等待表发生裁剪，迟到事件不得转成一次主动下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL402';
    const retry = '/api/employee/files/download/DL403';
    await r.invoke('desktop:download', url, { attachmentRefId: '402' });
    const first = downloadItem(r.downloads.at(-1), 'retry.txt');
    r.session.emit('will-download', {}, first);
    first.emit('done', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retry, { attachmentRefId: '402', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_001, true);
    for (let n = 0; n < 201; n++) {
      try { await r.invoke('desktop:download', '/api/employee/files/download/DL' + (500 + n), { attachmentRefId: String(500 + n) }); }
      catch (e) { assert.match(e.message, /等候|等待|稍后|任务过多|繁忙|上限/); break; }
    }
    const late = downloadItem(retryDispatch, 'retry.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, assigned: !!late.target, statuses: r.invoke('downloads:list', ctx).map(x => x.status).sort() },
      { cancelled: true, assigned: false, statuses: ['failed'] });
  } finally { r.cleanup(); }
});

test('桌面下载 IPC 按登录上下文受理，旧上下文拒绝且合法无上下文入口仍兼容', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctxA = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL501';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '501' }, ctxA);
    const first = downloadItem(r.downloads.at(-1), 'first.txt');
    r.session.emit('will-download', {}, first); first.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctxA).map(row => [row.fileName, row.status]), [['first.txt', 'done']]);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const ctxB = await r.invoke('cache:context');
    assert.notEqual(ctxB, ctxA);
    const before = r.downloads.length;
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/DL502', { attachmentRefId: '502' }, ctxA), /本地账号已切换/);
    assert.equal(r.downloads.length, before);
    assert.deepEqual(r.invoke('downloads:list', ctxB).map(row => [row.fileName, row.status]), [['first.txt', 'done']]);
    const legacyUrl = '/api/employee/files/download/DL503';
    await r.invoke('desktop:download', legacyUrl, { attachmentRefId: '503' });
    const legacy = downloadItem(r.downloads.at(-1), 'legacy.txt');
    r.session.emit('will-download', {}, legacy); legacy.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctxB).map(row => [row.fileName, row.status]).sort(), [['first.txt', 'done'], ['legacy.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('待关联队列达到容量上限时派发前限流，消费后释放容量并保留映射', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const urls = [];
    for (let i = 0; i < 200; ++i) {
      const url = '/api/employee/files/download/Q' + i;
      await r.invoke('desktop:download', url, { attachmentRefId: String(600 + i) });
      urls.push(r.downloads.at(-1));
    }
    assert.equal(r.downloads.length, 200);
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/Q-overflow', { attachmentRefId: '999' }), /下载等待任务过多，请稍后重试/);
    assert.equal(r.downloads.length, 200);
    const first = downloadItem(urls[0], 'q0.txt');
    r.session.emit('will-download', {}, first); first.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId]), [['q0.txt', 'done', '600']]);
    const nextUrl = '/api/employee/files/download/Q-next';
    await r.invoke('desktop:download', nextUrl, { attachmentRefId: '700' });
    assert.equal(r.downloads.length, 201);
    const next = downloadItem(r.downloads.at(-1), 'next.txt');
    r.session.emit('will-download', {}, next); next.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.attachmentRefId]).sort(), [['next.txt', '700'], ['q0.txt', '600']]);
  } finally { r.cleanup(); }
});

test('ReviewD1 重试超时且 10 分钟 TTL 前清理等待表，迟到事件仍被丢弃且不影响其他下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL601';
    const retryUrl = '/api/employee/files/download/DL602';
    const otherUrl = '/api/employee/files/download/DL603';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '601' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '601', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_000, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status]), [[failed.id, 'failed']]);
    r.advanceBy(10 * 60_000 - 15_000 - 1);
    await r.invoke('desktop:download', otherUrl, { attachmentRefId: '602' });
    const other = downloadItem(r.downloads.at(-1), 'other.txt');
    r.session.emit('will-download', {}, other);
    other.emit('done', {}, 'completed');
    assert.equal(other.target, path.join(r.dir, 'other.txt'));
    const late = downloadItem(retryDispatch, 'late.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.ok(rows.some(row => row.id === failed.id && row.status === 'failed'));
    assert.ok(rows.some(row => row.fileName === 'other.txt' && row.status === 'done'));
    assert.ok(!rows.some(row => row.fileName === 'late.txt'));
  } finally { r.cleanup(); }
});

test('ReviewD2 重试超时并经过 10 分钟 TTL 清理后，迟到事件不得分配路径或新增记录且不干扰手动重试', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL611';
    const retryUrl = '/api/employee/files/download/DL612';
    const otherUrl = '/api/employee/files/download/DL613';
    const manualUrl = '/api/employee/files/download/DL614';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '611' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '611', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_000, true);
    r.advanceBy(10 * 60_000);
    await r.invoke('desktop:download', otherUrl, { attachmentRefId: '613' });
    const other = downloadItem(r.downloads.at(-1), 'other.txt');
    r.session.emit('will-download', {}, other);
    other.emit('done', {}, 'completed');
    const otherRow = r.invoke('downloads:list', ctx).find(row => row.fileName === 'other.txt');
    assert.equal(otherRow.status, 'done');
    const late = downloadItem(retryDispatch, 'late.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const rowsBeforeRetry = r.invoke('downloads:list', ctx);
    assert.deepEqual(rowsBeforeRetry.map(row => [row.fileName, row.status]).sort(), [['other.txt', 'done'], ['slow.txt', 'failed']]);
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '611', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    assert.equal(manual.target, path.join(r.dir, 'slow.txt'));
    const finalRows = r.invoke('downloads:list', ctx);
    assert.deepEqual(finalRows.map(row => [row.id, row.fileName, row.status, row.savePath]).sort(), [
      [failed.id, 'slow.txt', 'done', path.join(r.dir, 'slow.txt')],
      [otherRow.id, 'other.txt', 'done', path.join(r.dir, 'other.txt')],
    ].sort());
  } finally { r.cleanup(); }
});

test('ReviewD3 同账号重新登录期间清理过期等待项后，旧重试迟到事件仍被丢弃且新任务正常', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL621';
    const retryUrl = '/api/employee/files/download/DL622';
    const normalUrl = '/api/employee/files/download/DL623';
    const manualUrl = '/api/employee/files/download/DL624';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '621' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '621', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_000, true);
    r.advanceBy(10 * 60_000);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const reloginCtx = await r.invoke('cache:context');
    assert.notEqual(reloginCtx, ctx);
    const late = downloadItem(retryDispatch, 'late.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status]), [[failed.id, 'failed']]);
    await r.invoke('desktop:download', normalUrl, { attachmentRefId: '623' });
    const normal = downloadItem(r.downloads.at(-1), 'normal.txt');
    r.session.emit('will-download', {}, normal);
    normal.emit('done', {}, 'completed');
    assert.equal(normal.target, path.join(r.dir, 'normal.txt'));
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '621', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    assert.equal(manual.target, path.join(r.dir, 'slow.txt'));
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.fileName, row.status]).sort(), [['normal.txt', 'done'], ['slow.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('ReviewD4 重试超时后的过期任务不占用有效等待队列容量且队列保持有界', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL631';
    const retryUrl = '/api/employee/files/download/DL632';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '631' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '631', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_000, true);
    const urls = [];
    for (let i = 0; i < 200; ++i) {
      const url = '/api/employee/files/download/QD' + i;
      await r.invoke('desktop:download', url, { attachmentRefId: String(700 + i) });
      urls.push(r.downloads.at(-1));
    }
    const dispatched = r.downloads.length;
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/QD-overflow', { attachmentRefId: '899' }), /下载等待任务过多，请稍后重试/);
    assert.equal(r.downloads.length, dispatched);
    const late = downloadItem(retryDispatch, 'late.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const q0 = downloadItem(urls[0], 'q0.txt');
    r.session.emit('will-download', {}, q0);
    q0.emit('done', {}, 'completed');
    assert.equal(q0.target, path.join(r.dir, 'q0.txt'));
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status]).sort(), [['q0.txt', 'done'], ['slow.txt', 'failed']]);
    const nextUrl = '/api/employee/files/download/QD-next';
    await r.invoke('desktop:download', nextUrl, { attachmentRefId: '899' });
    const next = downloadItem(r.downloads.at(-1), 'next.txt');
    r.session.emit('will-download', {}, next);
    next.emit('done', {}, 'completed');
    assert.equal(next.target, path.join(r.dir, 'next.txt'));
    assert.ok(!r.invoke('downloads:list', ctx).some(row => row.fileName === 'late.txt'));
  } finally { r.cleanup(); }
});

async function seedExpiredRetry(r, prefix) {
  await r.invoke('settings:choose-download-directory');
  await r.invoke('cache:bind-account');
  const ctx = await r.invoke('cache:context');
  const firstUrl = `/api/employee/files/download/${prefix}-1`;
  const retryUrl = `/api/employee/files/download/${prefix}-2`;
  const manualUrl = `/api/employee/files/download/${prefix}-3`;
  await r.invoke('desktop:download', firstUrl, { attachmentRefId: prefix });
  const first = downloadItem(r.downloads.at(-1), 'slow.txt');
  r.session.emit('will-download', {}, first);
  first.emit('updated', {}, 'interrupted');
  const [failed] = r.invoke('downloads:list', ctx);
  await r.invoke('desktop:download', retryUrl, { attachmentRefId: prefix, retryOf: failed.id });
  const retryDispatch = r.downloads.at(-1);
  r.advanceBy(15_001, true);
  r.advanceBy(10 * 60_000);
  return { ctx, firstUrl, retryUrl: retryDispatch, manualUrl, failed };
}

test('ReviewE1 同账号重新登录取消已入队重试，失败记录仍可手动重试', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL701';
    const retryUrl = '/api/employee/files/download/DL702';
    const manualUrl = '/api/employee/files/download/DL703';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '701' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '701', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status]), [[failed.id, 'starting']]);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const reloginCtx = await r.invoke('cache:context');
    assert.notEqual(reloginCtx, ctx);
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status]), [[failed.id, 'failed']]);
    const late = downloadItem(retryDispatch, 'slow.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '701', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    assert.equal(manual.target, path.join(r.dir, 'slow.txt'));
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status, row.savePath]), [[failed.id, 'done', path.join(r.dir, 'slow.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewE2 超过 TTL 清理后旧迟到事件先到，不得占用新重试路径或新增重复记录', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    const { ctx, retryUrl, manualUrl, failed } = await seedExpiredRetry(r, '801');
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '801', retryOf: failed.id });
    const manualDispatch = r.downloads.at(-1);
    const old = downloadItem(retryUrl, 'slow.txt');
    r.session.emit('will-download', {}, old);
    const manual = downloadItem(manualDispatch, 'slow.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    const rows = r.invoke('downloads:list', ctx);
    assert.deepEqual({ cancelled: old.cancelled, target: old.target }, { cancelled: true, target: undefined });
    assert.equal(manual.target, path.join(r.dir, 'slow.txt'));
    assert.deepEqual(rows.map(row => [row.id, row.status, row.savePath]), [[failed.id, 'done', path.join(r.dir, 'slow.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewE3 新重试完成后旧迟到事件到达，不得覆盖新结果或新增重复记录', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    const { ctx, retryUrl, manualUrl, failed } = await seedExpiredRetry(r, '811');
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '811', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    const old = downloadItem(retryUrl, 'slow.txt');
    r.session.emit('will-download', {}, old);
    if (!old.cancelled) old.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: old.cancelled, target: old.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.savePath]), [[failed.id, 'done', path.join(r.dir, 'slow.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewE4 过期标记存在时同 URL 新重试任务按 pending 优先受理，后续同 URL 迟到事件被丢弃', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL821';
    const retryUrl = '/api/employee/files/download/DL822';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '821' });
    const first = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '821', retryOf: failed.id });
    const expiredRetryDispatch = r.downloads.at(-1);
    r.advanceBy(15_001, true);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '821', retryOf: failed.id });
    const current = downloadItem(r.downloads.at(-1), 'slow.txt');
    r.session.emit('will-download', {}, current);
    current.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: current.cancelled, target: current.target }, { cancelled: false, target: path.join(r.dir, 'slow.txt') });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.savePath]), [[failed.id, 'done', path.join(r.dir, 'slow.txt')]]);
    const late = downloadItem(expiredRetryDispatch, 'slow.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.equal(r.invoke('downloads:list', ctx).length, 1);
  } finally { r.cleanup(); }
});

test('ReviewE5 过期标记不会误取消其他 URL 的合法无待关联原生下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const staleUrl = '/api/employee/files/download/DL831';
    await r.invoke('desktop:download', staleUrl, { attachmentRefId: '831' });
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/DL832', { attachmentRefId: '832' });
    const legacy = downloadItem('/api/employee/files/download/DL833', 'legacy-e5.txt');
    r.session.emit('will-download', {}, legacy);
    legacy.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: legacy.cancelled, target: legacy.target }, { cancelled: false, target: path.join(r.dir, 'legacy-e5.txt') });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.savePath]), [['legacy-e5.txt', 'done', path.join(r.dir, 'legacy-e5.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewE6 过期标记存在时同 URL 无待关联事件被丢弃（合成同 URL 复用场景）', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const staleUrl = '/api/employee/files/download/DL841';
    await r.invoke('desktop:download', staleUrl, { attachmentRefId: '841' });
    const staleDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/DL842', { attachmentRefId: '842' });
    const validDispatch = r.downloads.at(-1);
    const late = downloadItem(staleDispatch, 'late-e6.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const valid = downloadItem(validDispatch, 'valid-e6.txt');
    r.session.emit('will-download', {}, valid);
    valid.emit('done', {}, 'completed');
    assert.equal(valid.target, path.join(r.dir, 'valid-e6.txt'));
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status]), [['valid-e6.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('ReviewE7 普通待关联项在 TTL 前触发清理仍正常受理', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL851';
    await r.invoke('desktop:download', url, { attachmentRefId: '851' });
    const urlDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 - 1);
    await r.invoke('desktop:download', '/api/employee/files/download/DL852', { attachmentRefId: '852' });
    const item = downloadItem(urlDispatch, 'before-ttl.txt');
    r.session.emit('will-download', {}, item);
    item.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: item.cancelled, target: item.target }, { cancelled: false, target: path.join(r.dir, 'before-ttl.txt') });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status]), [['before-ttl.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('ReviewE8 普通待关联项超过 TTL 触发清理后，迟到事件不得转成新下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL861';
    await r.invoke('desktop:download', url, { attachmentRefId: '861' });
    const urlDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/DL862', { attachmentRefId: '862' });
    const validDispatch = r.downloads.at(-1);
    const late = downloadItem(urlDispatch, 'late-e8.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const valid = downloadItem(validDispatch, 'valid-e8.txt');
    r.session.emit('will-download', {}, valid);
    valid.emit('done', {}, 'completed');
    assert.equal(valid.target, path.join(r.dir, 'valid-e8.txt'));
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status]), [['valid-e8.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('ReviewE9 普通待关联项超过 TTL 但未触发清理时，迟到事件仍不得转成新下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/DL871';
    await r.invoke('desktop:download', url, { attachmentRefId: '871' });
    const urlDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 + 1);
    const late = downloadItem(urlDispatch, 'late-e9.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', ctx), []);
  } finally { r.cleanup(); }
});

test('ReviewE10 恰好 200 条过期标记内，迟到事件仍被丢弃', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const urls = [];
    for (let i = 0; i < 200; ++i) {
      const url = '/api/employee/files/download/EV' + i;
      await r.invoke('desktop:download', url, { attachmentRefId: String(1000 + i) });
      urls.push(r.downloads.at(-1));
    }
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/EV200', { attachmentRefId: '1200' });
    const late = downloadItem(urls[0], 'late-e10.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', ctx), []);
  } finally { r.cleanup(); }
});

test('ReviewE11 第 201 条过期标记淘汰后，旧事件不得占用新任务路径或新增记录（边界红测）', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const urls = [];
    for (let i = 0; i < 200; ++i) {
      const url = '/api/employee/files/download/EB' + i;
      await r.invoke('desktop:download', url, { attachmentRefId: String(1300 + i) });
      urls.push(r.downloads.at(-1));
    }
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/EB200', { attachmentRefId: '1500' });
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', '/api/employee/files/download/EB201', { attachmentRefId: '1501' });
    const current = downloadItem(r.downloads.at(-1), 'boundary.txt');
    const lateOldest = downloadItem(urls[0], 'boundary.txt');
    r.session.emit('will-download', {}, lateOldest);
    const lateKept = downloadItem(urls[1], 'boundary-kept.txt');
    r.session.emit('will-download', {}, lateKept);
    r.session.emit('will-download', {}, current);
    current.emit('done', {}, 'completed');
    if (!lateOldest.cancelled) lateOldest.emit('done', {}, 'completed');
    if (!lateKept.cancelled) lateKept.emit('done', {}, 'completed');
    assert.deepEqual({
      oldestCancelled: lateOldest.cancelled,
      oldestTarget: lateOldest.target,
      keptCancelled: lateKept.cancelled,
      keptTarget: lateKept.target,
      currentTarget: current.target,
    }, {
      oldestCancelled: true,
      oldestTarget: undefined,
      keptCancelled: true,
      keptTarget: undefined,
      currentTarget: path.join(r.dir, 'boundary.txt'),
    });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.savePath]), [['boundary.txt', 'done', path.join(r.dir, 'boundary.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewF1 重试受理后等待原生任务超时，真实列表回写启动超时错误并允许手动重试成功', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL701';
    const retryUrl = '/api/employee/files/download/DL702';
    const manualUrl = '/api/employee/files/download/DL703';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '701' });
    const first = downloadItem(r.downloads.at(-1), 'timeout-feedback.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, undefined);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '701', retryOf: failed.id });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status]), [[failed.id, 'starting']]);
    const dispatched = r.downloads.length;
    assert.equal(dispatched, 2);
    r.advanceBy(10_000);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [[failed.id, 'starting', null]]);
    r.advanceBy(4_999);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [[failed.id, 'starting', null]]);
    r.advanceBy(1, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'failed', '下载启动超时，请重试', 0],
    ]);
    assert.equal(r.downloads.length, dispatched);
    r.advanceBy(30_000, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'failed', '下载启动超时，请重试'],
    ]);
    assert.equal(r.downloads.length, dispatched);
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '701', retryOf: failed.id });
    assert.equal(r.downloads.length, dispatched + 1);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [[failed.id, 'starting', null]]);
    const manual = downloadItem(r.downloads.at(-1), 'timeout-feedback.txt');
    r.session.emit('will-download', {}, manual);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'pending', null, 1],
    ]);
    manual.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0, row.savePath]), [
      [failed.id, 'done', null, 1, manual.target],
    ]);
  } finally { r.cleanup(); }
});

test('ReviewF2 正常启动与同 ID 重试成功不残留超时错误，旧任务回调不覆盖结果', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const normalUrl = '/api/employee/files/download/DL711';
    await r.invoke('desktop:download', normalUrl, { attachmentRefId: '711' });
    const normal = downloadItem(r.downloads.at(-1), 'normal-start.txt');
    r.session.emit('will-download', {}, normal);
    normal.emit('done', {}, 'completed');
    r.advanceBy(30_000, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.status, row.error ?? null]), [['done', null]]);
    const firstUrl = '/api/employee/files/download/DL712';
    const retryUrl = '/api/employee/files/download/DL713';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '712' });
    const first = downloadItem(r.downloads.at(-1), 'retry-success.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', ctx).find(row => row.fileName === 'retry-success.txt');
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '712', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(5_000);
    const retry = downloadItem(retryDispatch, 'retry-success.txt');
    r.session.emit('will-download', {}, retry);
    retry.emit('done', {}, 'completed');
    const dispatched = r.downloads.length;
    r.advanceBy(30_000, true);
    first.emit('updated', {}, 'progressing');
    first.emit('done', {}, 'failed');
    const rows = r.invoke('downloads:list', ctx);
    assert.deepEqual(rows.filter(row => row.fileName === 'retry-success.txt').map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'done', null, 1],
    ]);
    assert.equal(rows.length, 2);
    assert.equal(r.downloads.length, dispatched);
  } finally { r.cleanup(); }
});

test('ReviewF3 同账号重登清除等待中的重试后，旧定时器与迟到事件不误写超时错误', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL721';
    const retryUrl = '/api/employee/files/download/DL722';
    const manualUrl = '/api/employee/files/download/DL723';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '721' });
    const first = downloadItem(r.downloads.at(-1), 'relogin-timeout.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '721', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status]), [[failed.id, 'starting']]);
    r.advanceBy(5_000);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const reloginCtx = await r.invoke('cache:context');
    assert.notEqual(reloginCtx, ctx);
    r.advanceBy(20_000, true);
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'failed', null],
    ]);
    const late = downloadItem(retryDispatch, 'relogin-timeout.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'failed', null],
    ]);
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '721', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'relogin-timeout.txt');
    r.session.emit('will-download', {}, manual);
    manual.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', reloginCtx).map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'done', null, 1],
    ]);
  } finally { r.cleanup(); }
});

test('ReviewF4 prepareRetry 未结束超时不回写原生启动超时错误', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const firstUrl = '/api/employee/files/download/DL731';
    const retryUrl = '/api/employee/files/download/DL732';
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '731' });
    const stuck = downloadItem(r.downloads.at(-1), 'prepare-timeout.txt', { onCancel: () => undefined });
    r.session.emit('will-download', {}, stuck);
    stuck.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    assert.equal(failed.status, 'failed');
    const pending = r.invoke('desktop:download', retryUrl, { attachmentRefId: '731', retryOf: failed.id });
    r.advanceBy(2_000, true);
    await assert.rejects(pending, /旧下载任务未结束，请稍后重试/);
    r.advanceBy(20_000, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'failed', null],
    ]);
    assert.equal(r.downloads.length, 1);
  } finally { r.cleanup(); }
});

async function verifyTimeoutStorageFailure(mode) {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const base = mode === 'list' ? 800 : 820;
    const otherUrl = `/api/employee/files/download/DL${base + 1}`;
    const firstUrl = `/api/employee/files/download/DL${base + 2}`;
    const retryUrl = `/api/employee/files/download/DL${base + 3}`;
    const manualUrl = `/api/employee/files/download/DL${base + 4}`;
    await r.invoke('desktop:download', otherUrl, { attachmentRefId: String(base + 1) });
    const other = downloadItem(r.downloads.at(-1), 'other-task.txt');
    r.session.emit('will-download', {}, other);
    other.emit('done', {}, 'completed');
    const otherRow = r.invoke('downloads:list', ctx).find(row => row.fileName === 'other-task.txt');
    assert.equal(otherRow.status, 'done');
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: String(base + 2) });
    const first = downloadItem(r.downloads.at(-1), 'storage-failure.txt');
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx).filter(row => row.fileName === 'storage-failure.txt');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, undefined);
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: String(base + 2), retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    assert.deepEqual(r.invoke('downloads:list', ctx).filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'starting', null],
    ]);
    const dispatched = r.downloads.length;
    r.advanceBy(14_999);
    assert.deepEqual(r.invoke('downloads:list', ctx).filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'starting', null],
    ]);
    assert.equal(r.downloads.length, dispatched);

    const originalList = Transfers.prototype.list;
    const originalSave = Transfers.prototype.save;
    let pendingThrow = true;
    if (mode === 'list') {
      Transfers.prototype.list = function (scope) {
        if (pendingThrow) {
          pendingThrow = false;
          throw new Error('synthetic timeout list failure');
        }
        return originalList.call(this, scope);
      };
    } else {
      Transfers.prototype.save = function (scope, id, metadata) {
        if (pendingThrow && metadata && metadata.error === '下载启动超时，请重试') {
          pendingThrow = false;
          throw new Error('synthetic timeout save failure');
        }
        return originalSave.call(this, scope, id, metadata);
      };
    }
    let timerError = null;
    try {
      r.advanceBy(1, true);
    } catch (error) {
      timerError = error;
    } finally {
      Transfers.prototype.list = originalList;
      Transfers.prototype.save = originalSave;
    }
    assert.equal(timerError, null, `timeout timer escaped: ${timerError && timerError.message}`);

    let rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'failed', null, 0],
    ]);
    assert.deepEqual(rows.filter(row => row.fileName === 'other-task.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [otherRow.id, 'done', null],
    ]);
    assert.equal(r.downloads.length, dispatched);
    r.advanceBy(30_000, true);
    assert.equal(r.downloads.length, dispatched);

    const late = downloadItem(retryDispatch, 'storage-failure.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'failed', null],
    ]);
    assert.equal(r.downloads.length, dispatched);

    await r.invoke('desktop:download', manualUrl, { attachmentRefId: String(base + 2), retryOf: failed.id });
    assert.equal(r.downloads.length, dispatched + 1);
    rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [failed.id, 'starting', null],
    ]);
    assert.deepEqual(rows.filter(row => row.fileName === 'other-task.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [otherRow.id, 'done', null],
    ]);
    const manual = downloadItem(r.downloads.at(-1), 'storage-failure.txt');
    r.session.emit('will-download', {}, manual);
    rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0]), [
      [failed.id, 'pending', null, 1],
    ]);
    manual.emit('done', {}, 'completed');
    rows = r.invoke('downloads:list', ctx);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(row => row.fileName === 'storage-failure.txt').map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0, row.savePath]), [
      [failed.id, 'done', null, 1, manual.target],
    ]);
    assert.deepEqual(rows.filter(row => row.fileName === 'other-task.txt').map(row => [row.id, row.status, row.error ?? null]), [
      [otherRow.id, 'done', null],
    ]);
    assert.equal(r.downloads.length, dispatched + 1);
  } finally { r.cleanup(); }
}

test('ReviewG1 记录超时提示时列表读取合成抛错不逃逸且释放占用后可手动重试', async () => {
  await verifyTimeoutStorageFailure('list');
});

test('ReviewG2 记录超时提示时保存写入合成抛错不逃逸且释放占用后可手动重试', async () => {
  await verifyTimeoutStorageFailure('save');
});

test('ReviewG3 正常列表读取错误仍向上抛出不被超时提示保护吞掉', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const originalList = Transfers.prototype.list;
    Transfers.prototype.list = function () { throw new Error('synthetic normal list failure'); };
    try {
      assert.throws(() => r.invoke('downloads:list', ctx), /synthetic normal list failure/);
    } finally {
      Transfers.prototype.list = originalList;
    }
  } finally { r.cleanup(); }
});

test('ReviewH1 两处派发入口生成唯一片段标记并保留原路径查询与原有片段', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const basePath = '/api/employee/files/download/WF151?ticket=T%2B1&x=%E4%B8%AD';
    const expected = new URL(basePath, 'http://127.0.0.1:5174');
    await r.invoke('desktop:download', basePath, { attachmentRefId: '1501' });
    await r.invoke('desktop:download', basePath, { attachmentRefId: '1502' });
    const firstDispatch = r.dispatches[0];
    const secondDispatch = r.dispatches[1];
    const firstUrl = new URL(firstDispatch.url);
    const secondUrl = new URL(secondDispatch.url);
    assert.equal(firstUrl.origin + firstUrl.pathname + firstUrl.search, expected.origin + expected.pathname + expected.search);
    assert.equal(secondUrl.origin + secondUrl.pathname + secondUrl.search, expected.origin + expected.pathname + expected.search);
    assert.match(firstUrl.hash, /^#__wf_dispatch=[0-9a-f-]{36}$/);
    assert.match(secondUrl.hash, /^#__wf_dispatch=[0-9a-f-]{36}$/);
    assert.notEqual(firstUrl.hash, secondUrl.hash);
    assert.equal(firstDispatch.options.headers['X-Workforce-Client'], 'desktop');
    assert.equal(secondDispatch.options.headers['X-Workforce-Client'], 'desktop');
    const openResult = r.win.webContents.openHandler({ url: 'http://127.0.0.1:5174/api/employee/files/download/WO151?slot=2#view=origin' });
    assert.equal(openResult.action, 'deny');
    const windowDispatch = r.dispatches.at(-1);
    const windowUrl = new URL(windowDispatch.url);
    assert.equal(windowUrl.origin + windowUrl.pathname + windowUrl.search, 'http://127.0.0.1:5174/api/employee/files/download/WO151?slot=2');
    assert.match(windowUrl.hash, /^#view=origin&__wf_dispatch=[0-9a-f-]{36}$/);
    assert.equal(windowDispatch.options.headers['X-Workforce-Client'], 'desktop');
  } finally { r.cleanup(); }
});

test('ReviewH2 同 URL 旧派发迟到不抢新任务，重复事件不占路径且同名冲突正常避让', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/H2';
    await r.invoke('desktop:download', url, { attachmentRefId: '1502' });
    const oldDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 + 1);
    await r.invoke('desktop:download', url, { attachmentRefId: '1502' });
    const newDispatch = r.downloads.at(-1);
    assert.notEqual(oldDispatch, newDispatch);
    const old = downloadItem(oldDispatch, 'same.txt');
    r.session.emit('will-download', {}, old);
    assert.deepEqual({ cancelled: old.cancelled, target: old.target }, { cancelled: true, target: undefined });
    const current = downloadItem(newDispatch, 'same.txt');
    r.session.emit('will-download', {}, current);
    assert.equal(current.cancelled, false);
    assert.equal(current.target, path.join(r.dir, 'same.txt'));
    const duplicate = downloadItem(newDispatch, 'same.txt');
    r.session.emit('will-download', {}, duplicate);
    assert.deepEqual({ cancelled: duplicate.cancelled, target: duplicate.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]), [['same.txt', 'pending', '1502', path.join(r.dir, 'same.txt')]]);
    await r.invoke('desktop:download', url, { attachmentRefId: '1503' });
    const conflictDispatch = r.downloads.at(-1);
    const conflict = downloadItem(conflictDispatch, 'same.txt');
    r.session.emit('will-download', {}, conflict);
    assert.equal(conflict.cancelled, false);
    assert.equal(conflict.target, path.join(r.dir, 'same (1).txt'));
    current.emit('done', {}, 'completed');
    conflict.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]).sort(), [
      ['same.txt', 'done', '1502', path.join(r.dir, 'same.txt')],
      ['same.txt', 'done', '1503', path.join(r.dir, 'same (1).txt')],
    ].sort());
  } finally { r.cleanup(); }
});

test('ReviewH3 超过 200 条且在 400 条后迟到的事件仍被取消，不占路径不新增记录', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const batches = [];
    for (let batch = 0; batch < 2; batch++) {
      const urls = [];
      for (let i = 0; i < 200; i++) {
        const pathUrl = '/api/employee/files/download/H3-' + (batch * 200 + i);
        await r.invoke('desktop:download', pathUrl, { attachmentRefId: String(3000 + batch * 200 + i) });
        urls.push(r.downloads.at(-1));
      }
      batches.push(urls);
      r.advanceBy(10 * 60_000 + 1);
    }
    await r.invoke('desktop:download', '/api/employee/files/download/H3-current', { attachmentRefId: '3999' });
    const currentDispatch = r.downloads.at(-1);
    const lateEvents = [batches[0][0], batches[0][199], batches[1][0], batches[1][199]].map(url => downloadItem(url, 'boundary-more.txt'));
    for (const item of lateEvents) r.session.emit('will-download', {}, item);
    const current = downloadItem(currentDispatch, 'boundary-more.txt');
    r.session.emit('will-download', {}, current);
    current.emit('done', {}, 'completed');
    for (const item of lateEvents) if (!item.cancelled) item.emit('done', {}, 'completed');
    assert.deepEqual(lateEvents.map(item => ({ cancelled: item.cancelled, target: item.target })), [
      { cancelled: true, target: undefined },
      { cancelled: true, target: undefined },
      { cancelled: true, target: undefined },
      { cancelled: true, target: undefined },
    ]);
    assert.equal(current.cancelled, false);
    assert.equal(current.target, path.join(r.dir, 'boundary-more.txt'));
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId]), [['boundary-more.txt', 'done', '3999']]);
  } finally { r.cleanup(); }
});

test('ReviewH4 超过 TTL 未触发清理的受管迟到事件被取消，未标记原生与 Blob 下载保留', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/H4-stale', { attachmentRefId: '1511' });
    const staleDispatch = r.downloads.at(-1);
    r.advanceBy(10 * 60_000 + 1);
    const late = downloadItem(staleDispatch, 'late-h4.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    const native = downloadItem('/api/employee/files/download/NATIVE-H4', 'native-h4.txt');
    r.session.emit('will-download', {}, native);
    native.emit('done', {}, 'completed');
    assert.equal(native.cancelled, false);
    assert.equal(native.target, path.join(r.dir, 'native-h4.txt'));
    const blob = downloadItem('blob:http://127.0.0.1:5174/h4-blob', 'blob-h4.txt');
    r.session.emit('will-download', {}, blob);
    blob.emit('done', {}, 'completed');
    assert.equal(blob.cancelled, false);
    assert.equal(blob.target, path.join(r.dir, 'blob-h4.txt'));
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status]).sort(), [['blob-h4.txt', 'done'], ['native-h4.txt', 'done']]);
  } finally { r.cleanup(); }
});

test('ReviewH5 启动超时后旧重试标记取消且手动重试同名正常', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/H5-first', { attachmentRefId: '1521' });
    const first = downloadItem(r.downloads.at(-1), 'timeout15.txt');
    r.session.emit('will-download', {}, first); first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', '/api/employee/files/download/H5-retry', { attachmentRefId: '1521', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    r.advanceBy(15_001, true);
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [[failed.id, 'failed', '下载启动超时，请重试']]);
    const late = downloadItem(retryDispatch, 'timeout15.txt');
    r.session.emit('will-download', {}, late);
    if (!late.cancelled) late.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null]), [[failed.id, 'failed', '下载启动超时，请重试']]);
    await r.invoke('desktop:download', '/api/employee/files/download/H5-manual', { attachmentRefId: '1521', retryOf: failed.id });
    const manual = downloadItem(r.downloads.at(-1), 'timeout15.txt');
    r.session.emit('will-download', {}, manual);
    assert.equal(manual.cancelled, false);
    assert.equal(manual.target, path.join(r.dir, 'timeout15.txt'));
    manual.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.error ?? null, row.retryCount ?? 0, row.savePath]), [[failed.id, 'done', null, 1, path.join(r.dir, 'timeout15.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewH6 登出重登后同 URL 旧派发标记被取消，新标记接管新任务', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const oldCtx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/H6-relogin';
    await r.invoke('desktop:download', url, { attachmentRefId: '1531' });
    const oldDispatch = r.downloads.at(-1);
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const newCtx = await r.invoke('cache:context');
    assert.notEqual(newCtx, oldCtx);
    await r.invoke('desktop:download', url, { attachmentRefId: '1532' });
    const newDispatch = r.downloads.at(-1);
    assert.notEqual(oldDispatch, newDispatch);
    const old = downloadItem(oldDispatch, 'relogin15.txt');
    r.session.emit('will-download', {}, old);
    assert.deepEqual({ cancelled: old.cancelled, target: old.target }, { cancelled: true, target: undefined });
    const current = downloadItem(newDispatch, 'relogin15.txt');
    r.session.emit('will-download', {}, current);
    assert.equal(current.cancelled, false);
    assert.equal(current.target, path.join(r.dir, 'relogin15.txt'));
    current.emit('done', {}, 'completed');
    const duplicate = downloadItem(oldDispatch, 'relogin15.txt');
    r.session.emit('will-download', {}, duplicate);
    if (!duplicate.cancelled) duplicate.emit('done', {}, 'completed');
    assert.deepEqual({ cancelled: duplicate.cancelled, target: duplicate.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', newCtx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]), [['relogin15.txt', 'done', '1532', path.join(r.dir, 'relogin15.txt')]]);
  } finally { r.cleanup(); }
});

test('ReviewH7 正常重试沿用同一记录标记，同名新任务按各自标记避让', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    await r.invoke('desktop:download', '/api/employee/files/download/H7-first', { attachmentRefId: '1541' });
    const first = downloadItem(r.downloads.at(-1), 'retry15.txt');
    r.session.emit('will-download', {}, first); first.emit('updated', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', '/api/employee/files/download/H7-retry', { attachmentRefId: '1541', retryOf: failed.id });
    const retryDispatch = r.downloads.at(-1);
    const retry = downloadItem(retryDispatch, 'retry15.txt');
    r.session.emit('will-download', {}, retry);
    assert.equal(retry.cancelled, false);
    assert.equal(retry.target, path.join(r.dir, 'retry15.txt'));
    retry.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.id, row.status, row.retryCount ?? 0, row.savePath]), [[failed.id, 'done', 1, path.join(r.dir, 'retry15.txt')]]);
    fs.writeFileSync(path.join(r.dir, 'retry15.txt'), 'existing');
    await r.invoke('desktop:download', '/api/employee/files/download/H7-conflict', { attachmentRefId: '1542' });
    const conflictDispatch = r.downloads.at(-1);
    assert.notEqual(new URL(retryDispatch).hash, new URL(conflictDispatch).hash);
    const conflict = downloadItem(conflictDispatch, 'retry15.txt');
    r.session.emit('will-download', {}, conflict);
    assert.equal(conflict.cancelled, false);
    assert.equal(conflict.target, path.join(r.dir, 'retry15 (1).txt'));
    conflict.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]).sort(), [
      ['retry15.txt', 'done', '1541', path.join(r.dir, 'retry15.txt')],
      ['retry15.txt', 'done', '1542', path.join(r.dir, 'retry15 (1).txt')],
    ].sort());
  } finally { r.cleanup(); }
});

test('ReviewR1 同 URL 两个同时有效派发按实际 URL 逆序归属且同名路径不串扰', async () => {
  const r = await runtime();
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const ctx = await r.invoke('cache:context');
    const url = '/api/employee/files/download/SAME-R1?ticket=RT1';
    await r.invoke('desktop:download', url, { attachmentRefId: '1601' });
    await r.invoke('desktop:download', url, { attachmentRefId: '1602' });
    const [dispatchA, dispatchB] = r.dispatches.slice(-2);
    const urlA = new URL(dispatchA.url);
    const urlB = new URL(dispatchB.url);
    assert.equal(urlA.origin + urlA.pathname + urlA.search, urlB.origin + urlB.pathname + urlB.search);
    assert.match(urlA.hash, /^#__wf_dispatch=[0-9a-f-]{36}$/);
    assert.match(urlB.hash, /^#__wf_dispatch=[0-9a-f-]{36}$/);
    assert.notEqual(urlA.hash, urlB.hash);
    const itemB = downloadItem(dispatchB.url, 'shared-r1.txt');
    r.session.emit('will-download', {}, itemB);
    assert.equal(itemB.cancelled, false);
    assert.equal(itemB.target, path.join(r.dir, 'shared-r1.txt'));
    const itemA = downloadItem(dispatchA.url, 'shared-r1.txt');
    r.session.emit('will-download', {}, itemA);
    assert.equal(itemA.cancelled, false);
    assert.equal(itemA.target, path.join(r.dir, 'shared-r1 (1).txt'));
    const rowsWhilePending = r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]).sort((a, b) => a[2].localeCompare(b[2]));
    assert.deepEqual(rowsWhilePending, [
      ['shared-r1.txt', 'pending', '1601', path.join(r.dir, 'shared-r1 (1).txt')],
      ['shared-r1.txt', 'pending', '1602', path.join(r.dir, 'shared-r1.txt')],
    ]);
    itemB.emit('done', {}, 'completed');
    itemA.emit('done', {}, 'completed');
    const rowsDone = r.invoke('downloads:list', ctx).map(row => [row.fileName, row.status, row.attachmentRefId, row.savePath]).sort((a, b) => a[2].localeCompare(b[2]));
    assert.deepEqual(rowsDone, [
      ['shared-r1.txt', 'done', '1601', path.join(r.dir, 'shared-r1 (1).txt')],
      ['shared-r1.txt', 'done', '1602', path.join(r.dir, 'shared-r1.txt')],
    ]);
    const duplicateB = downloadItem(dispatchB.url, 'shared-r1.txt');
    r.session.emit('will-download', {}, duplicateB);
    assert.deepEqual({ cancelled: duplicateB.cancelled, target: duplicateB.target }, { cancelled: true, target: undefined });
    assert.equal(r.invoke('downloads:list', ctx).length, 2);
  } finally { r.cleanup(); }
});

test('PR24-R02 注销后旧会话的200条等待不能阻塞重登首个下载', async () => {
  const r = await runtime({ fakeTimers: true });
  try {
    await r.invoke('settings:choose-download-directory');
    await r.invoke('cache:bind-account');
    const old = await r.invoke('cache:context');
    for (let i = 0; i < 200; i++) await r.invoke('desktop:download', '/api/employee/files/download/QA' + i, { attachmentRefId: String(i+1) }, old);
    await assert.rejects(r.invoke('desktop:download', '/api/employee/files/download/OVER', { attachmentRefId: '201' }, old), /下载等待任务过多/);
    const stale = r.downloads[0];
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const current = await r.invoke('cache:context');
    assert.notEqual(old, current);
    await r.invoke('desktop:download', '/api/employee/files/download/NEW', { attachmentRefId: '202' }, current);
    const late = downloadItem(stale, 'latest.txt');
    r.session.emit('will-download', {}, late);
    assert.equal(late.cancelled, true);
    const fresh = downloadItem(r.downloads.at(-1), 'latest.txt');
    r.session.emit('will-download', {}, fresh);
    assert.equal(fresh.target, path.join(r.dir, 'latest.txt'));
    fresh.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', current).map(x => [x.attachmentRefId, x.status]), [['202', 'done']]);
  } finally { r.cleanup(); }
});
