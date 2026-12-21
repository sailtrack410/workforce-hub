const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

async function runtime({ fakeTimers = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-runtime-'));
  const handlers = new Map(), shown = [], downloads = [];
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
      Object.assign(this.webContents, { session: { webRequest: { onCompleted() {} } }, getURL: () => 'http://127.0.0.1:5174', setWindowOpenHandler() {}, downloadURL: (url) => downloads.push(url), send: (_event, route) => { this.route = route; } });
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
  return { dir, win, windows: BrowserWindow.instances, shown, downloads, session, setUser: (value) => { user = value; }, setOffline: (value) => { offline = value; },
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
    const first = downloadItem(firstURL, 'fixture-a.txt');
    await r.invoke('desktop:download', firstURL, meta);
    r.session.emit('will-download', {}, first);
    first.emit('done', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    assert.equal(failed.status, 'failed');
    await r.invoke('desktop:download', nextURL, { ...meta, retryOf: failed.id });
    await r.invoke('cache:logout');
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');
    const secondCtx = await r.invoke('cache:context');
    const late = downloadItem(nextURL, 'fixture-a.txt');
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
    r.invoke('desktop:download', '/api/employee/files/download/fixture');
    assert.equal(r.downloads[0], 'http://127.0.0.1:5174/api/employee/files/download/fixture');
    await assert.rejects(r.invoke('desktop:download', 'file:///etc/passwd'), /下载地址/);
    assert.throws(() => r.invoke('settings:update', { windowState: {} }), /不可修改/);
    assert.throws(() => r.invoke('settings:update', { launchAtLogin: true }), /安装版/);
    const first = new EventEmitter(); Object.assign(first, { getFilename: () => 'report.txt', setSavePath: (value) => { first.target = value; } });
    const second = new EventEmitter(); Object.assign(second, { getFilename: () => 'report.txt', setSavePath: (value) => { second.target = value; } });
    for (const item of [first, second]) Object.assign(item, { getURLChain: () => ['http://127.0.0.1:5174/api/employee/files/download/fixture'], getURL: () => '', getSavePath: () => item.target, getTotalBytes: () => 100, getReceivedBytes: () => 25, isPaused: () => false, cancel: () => item.emit('done', {}, 'cancelled') });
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
    const item = downloadItem(url, 'one.txt');
    await r.invoke('desktop:download', url, { attachmentRefId: '802' });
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
    const first = downloadItem('/api/employee/files/download/DL1', 'drive-retry.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1', { attachmentRefId: '9007199254740993' });
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', context)[0];
    assert.equal(failed.status, 'failed');
    r.advanceBy(6500);
    const second = downloadItem('/api/employee/files/download/DL2', 'drive-retry.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL2', { attachmentRefId: '9007199254740993', retryOf: failed.id });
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
    const first = downloadItem('/api/employee/files/download/DL1', 'report.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1'); r.session.emit('will-download', {}, first);
    assert.equal(first.target, path.join(r.dir, 'report (1).txt'));
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    r.invoke('downloads:control', context, r.invoke('downloads:list', context).find(row => row.savePath === first.target).id, 'pause');
    const second = downloadItem('/api/employee/files/download/DL2', 'report.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL2'); r.session.emit('will-download', {}, second);
    assert.equal(second.target, path.join(r.dir, 'report (2).txt'));
    first.emit('done', {}, 'completed'); second.emit('done', {}, 'completed');
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
    const cancelled = downloadItem('/api/employee/files/download/DL3', 'partial.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL3'); r.session.emit('will-download', {}, cancelled);
    const cancelledId = r.invoke('downloads:list', context).find(row => row.savePath === cancelled.target).id;
    r.invoke('downloads:control', context, cancelledId, 'cancel');
    const afterCancel = downloadItem('/api/employee/files/download/DL4', 'partial.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL4'); r.session.emit('will-download', {}, afterCancel);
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
    const first = downloadItem(url, 'interrupted.txt');
    await r.invoke('desktop:download', url, { attachmentRefId: '804' });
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
    const first = downloadItem('/api/employee/files/download/DL1', 'drive-retry.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL1', { attachmentRefId: '9007199254740993' });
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
    const second = downloadItem('/api/employee/files/download/DL2', 'drive-retry.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL2', { attachmentRefId: '9007199254740993', retryOf: failed.id });
    r.session.emit('will-download', {}, second);
    assert.equal(second.target, path.join(r.dir, 'drive-retry.txt'));
    second.emit('updated', {}, 'interrupted');
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status, row.retryCount]), [[failed.id, 'failed', 1]]);
    fs.writeFileSync(path.join(r.dir, 'drive-retry.txt'), 'existing');
    const third = downloadItem('/api/employee/files/download/DL3', 'drive-retry.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL3', { attachmentRefId: '9007199254740993', retryOf: failed.id });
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
    r.setUser({ userId: '1002', displayName: 'Fixture B' });
    await r.invoke('cache:bind-account');
    const contextB = await r.invoke('cache:context');
    const directLate = downloadItem(staleDirect, 'same.txt');
    r.session.emit('will-download', {}, directLate);
    assert.deepEqual({ cancelled: directLate.cancelled, target: directLate.target, rows: r.invoke('downloads:list', contextB) }, { cancelled: true, target: undefined, rows: [] });
    const staleRelogin = '/api/employee/files/download/DL302';
    await r.invoke('desktop:download', staleRelogin, { attachmentRefId: '902' });
    await r.invoke('cache:logout');
    await r.invoke('cache:bind-account');
    const reloginCtx = await r.invoke('cache:context');
    const reloginLate = downloadItem(staleRelogin, 'same.txt');
    r.session.emit('will-download', {}, reloginLate);
    assert.deepEqual({ cancelled: reloginLate.cancelled, target: reloginLate.target, rows: r.invoke('downloads:list', reloginCtx) }, { cancelled: true, target: undefined, rows: [] });
    const normalUrl = '/api/employee/files/download/DL303';
    await r.invoke('desktop:download', normalUrl, { attachmentRefId: '903' });
    const normal = downloadItem(normalUrl, 'same.txt');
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
    const first = downloadItem(firstUrl, 'slow.txt');
    await r.invoke('desktop:download', firstUrl, { attachmentRefId: '811' });
    r.session.emit('will-download', {}, first);
    first.emit('updated', {}, 'interrupted');
    const failed = r.invoke('downloads:list', context)[0];
    assert.equal(failed.status, 'failed');
    const retryUrl = '/api/employee/files/download/DL312';
    await r.invoke('desktop:download', retryUrl, { attachmentRefId: '811', retryOf: failed.id });
    assert.equal(first.cancelled, true);
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.id, row.status]), [[failed.id, 'starting']]);
    const otherUrl = '/api/employee/files/download/DL313';
    await r.invoke('desktop:download', otherUrl, { attachmentRefId: '812' });
    const other = downloadItem(otherUrl, 'other.txt');
    r.session.emit('will-download', {}, other);
    assert.equal(other.target, path.join(r.dir, 'other.txt'));
    other.emit('done', {}, 'completed');
    r.advanceBy(15_000, true);
    const timeoutRows = r.invoke('downloads:list', context);
    assert.deepEqual(timeoutRows.map(row => [row.fileName, row.status]).sort(), [['other.txt', 'done'], ['slow.txt', 'failed']]);
    const late = downloadItem(retryUrl, 'slow.txt');
    r.session.emit('will-download', {}, late);
    assert.deepEqual({ cancelled: late.cancelled, target: late.target }, { cancelled: true, target: undefined });
    assert.deepEqual(r.invoke('downloads:list', context).map(row => [row.fileName, row.status]).sort(), [['other.txt', 'done'], ['slow.txt', 'failed']]);
    const manualUrl = '/api/employee/files/download/DL314';
    await r.invoke('desktop:download', manualUrl, { attachmentRefId: '811', retryOf: failed.id });
    const manual = downloadItem(manualUrl, 'slow.txt');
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
    const first = downloadItem('/api/employee/files/download/DL321', 'slow.txt');
    await r.invoke('desktop:download', '/api/employee/files/download/DL321', { attachmentRefId: '821' });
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
    const second = downloadItem(retryUrl, 'slow.txt');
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
    r.advanceBy(1);
    for (let n = 0; n < 201; n++) {
      try { await r.invoke('desktop:download', '/api/employee/files/download/DL' + (500 + n), { attachmentRefId: String(500 + n) }); }
      catch (e) { assert.match(e.message, /等候|等待|稍后|任务过多|繁忙|上限/); break; }
    }
    const first = downloadItem(firstURL, 'first.txt');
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
    const first = downloadItem(url, 'retry.txt');
    await r.invoke('desktop:download', url, { attachmentRefId: '402' });
    r.session.emit('will-download', {}, first);
    first.emit('done', {}, 'interrupted');
    const [failed] = r.invoke('downloads:list', ctx);
    await r.invoke('desktop:download', retry, { attachmentRefId: '402', retryOf: failed.id });
    r.advanceBy(15_001, true);
    for (let n = 0; n < 201; n++) {
      try { await r.invoke('desktop:download', '/api/employee/files/download/DL' + (500 + n), { attachmentRefId: String(500 + n) }); }
      catch (e) { assert.match(e.message, /等候|等待|稍后|任务过多|繁忙|上限/); break; }
    }
    const late = downloadItem(retry, 'retry.txt');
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
    const first = downloadItem(firstUrl, 'first.txt');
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
    const legacy = downloadItem(legacyUrl, 'legacy.txt');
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
      urls.push(url);
      await r.invoke('desktop:download', url, { attachmentRefId: String(600 + i) });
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
    const next = downloadItem(nextUrl, 'next.txt');
    r.session.emit('will-download', {}, next); next.emit('done', {}, 'completed');
    assert.deepEqual(r.invoke('downloads:list', ctx).map(row => [row.fileName, row.attachmentRefId]).sort(), [['next.txt', '700'], ['q0.txt', '600']]);
  } finally { r.cleanup(); }
});
