const { app, BrowserWindow, ipcMain, shell, dialog, Notification, screen, Tray, Menu, nativeImage, powerMonitor } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { MessageStore } = require('./message-store.cjs');
const { writeLocalUpload } = require('./local-upload.cjs');
const { Preferences, isQuietTime, windowBounds, downloadPath } = require('./preferences.cjs');
const { startAppServer } = require('./app-server.cjs');
const { LocalStore } = require('./local-store.cjs');
const { Diagnostics } = require('./diagnostics.cjs');
const { AssetCache } = require('./asset-cache.cjs');
const { Transfers } = require('./transfers.cjs');
const { Downloads } = require('./downloads.cjs');
const { dueReminders } = require('./reminders.cjs');
const { createHash, randomUUID } = require('node:crypto');

// 更名后复用已有数据目录，保留消息缓存和登录会话。
const legacyUserData = path.join(app.getPath('appData'), 'hub-web');
if (fs.existsSync(legacyUserData)) app.setPath('userData', legacyUserData);
app.setName('workforce');
app.setAppUserModelId('com.workforce.desktop');
const iconPath = path.join(__dirname, 'icons', 'workforce.png');

let store;
let mainWindow;
let imageViewerWindow;
let imageViewerData = null;
let imageViewerRevision = 0;
let imageViewerRequests;
let preferences;
let tray;
let quitting = false;
let saveWindowTimer;
let appServer;
let localStore;
let activeAccount;
let cacheContext;
let backendOrigin;
let binding;
let accountGeneration = 0;
let diagnostics;
let assets;
let transfers;
let downloads;
let downloadSession = 0;
const pendingDownloads = new Map();
const retryClaims = new Map();
const PENDING_DOWNLOAD_TTL_MS = 10 * 60_000;
const MAX_PENDING_DOWNLOADS = 200;
const RETRY_START_TIMEOUT_MS = 15_000;
const DOWNLOAD_DISPATCH_MARKER = '__wf_dispatch';
let reminderTimer;
let remindersOffline = false;
const notifications = new Map();
const notified = new Set();
const downloadPaths = new Map();
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let offlineDeadline;
let offlineExpiryTimer;
let lastConnectivityProbe;
const CONNECTIVITY_PROBE_INTERVAL_MS = 30_000;
const ONLINE_RECHECK_INTERVAL_MS = 5 * 60_000;

function closeImageViewer(destroy = true) {
  imageViewerRevision++;
  const viewer = imageViewerWindow;
  imageViewerWindow = undefined;
  imageViewerData = null;
  imageViewerRequests?.abort();
  imageViewerRequests = undefined;
  if (destroy && viewer && !viewer.isDestroyed()) viewer.destroy();
}

function createDispatchUrl(url, token) {
  const href = new URL(url).href;
  const marker = `${DOWNLOAD_DISPATCH_MARKER}=${token}`;
  return href.includes('#') ? `${href}&${marker}` : `${href}#${marker}`;
}

function extractDispatchToken(item) {
  const candidates = [...(item.getURLChain?.() || []), item.getURL?.()].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const hash = new URL(candidate).hash;
      if (!hash) continue;
      const values = new URLSearchParams(hash.slice(1)).getAll(DOWNLOAD_DISPATCH_MARKER);
      if (values.length) return values[values.length - 1] || '';
    } catch {
      // 忽略无法解析的链项，继续检查其余链项
    }
  }
  return null;
}

function prunePendingDownloads(now = Date.now()) {
  for (const [token, entry] of pendingDownloads) {
    if (now - entry.createdAt >= PENDING_DOWNLOAD_TTL_MS) pendingDownloads.delete(token);
  }
}

function ensurePendingDownloadCapacity() {
  prunePendingDownloads();
  // 旧会话遗留的失效登记不再占用当前会话名额，但仍保留到其迟到事件被取消为止。
  let live = 0;
  for (const entry of pendingDownloads.values()) if (!entry.expired) live += 1;
  if (live >= MAX_PENDING_DOWNLOADS) throw new Error('下载等待任务过多，请稍后重试');
}

function releaseRetryClaim(claim) {
  if (!claim) return;
  if (claim.timer) clearTimeout(claim.timer);
  claim.timer = undefined;
  if (retryClaims.get(claim.key) === claim) retryClaims.delete(claim.key);
}

function clearRetryClaims() {
  for (const claim of retryClaims.values()) if (claim.timer) clearTimeout(claim.timer);
  retryClaims.clear();
}

function acquireRetryClaim(scope, session, retryOf) {
  const key = scope + '\n' + retryOf;
  if (retryClaims.has(key)) throw new Error('下载正在启动，请稍后重试');
  const claim = { key, scope, session, retryOf, pending: null, started: false, timer: undefined };
  claim.timer = setTimeout(() => {
    if (retryClaims.get(key) !== claim) return;
    if (claim.pending) {
      claim.pending.expired = true;
      removePendingDownload(claim.pending);
      try {
        downloads?.markRetryTimeout(claim.scope, claim.retryOf);
      } catch {
        // 超时提示读写失败不应阻止释放重试占用
      }
    }
    releaseRetryClaim(claim);
  }, RETRY_START_TIMEOUT_MS);
  claim.timer?.unref?.();
  retryClaims.set(key, claim);
  return claim;
}

function queuePendingDownload(url, metadata, claim = null) {
  ensurePendingDownloadCapacity();
  const token = randomUUID();
  const pending = {
    token,
    url: createDispatchUrl(url, token),
    scope: activeAccount?.scope,
    session: downloadSession,
    metadata,
    createdAt: Date.now(),
    expired: false,
    claim,
  };
  pendingDownloads.set(token, pending);
  if (claim) { claim.pending = pending; claim.started = true; }
  return pending;
}

function removePendingDownload(pending) {
  if (pending) pendingDownloads.delete(pending.token);
}

function clearAccountResources() {
  lastConnectivityProbe = undefined;
  remindersOffline = false;
  closeImageViewer();
  downloadSession += 1;
  clearRetryClaims();
  downloads?.cancelAll();
  // 结束登录后旧会话的等待登记已失效，立即释放名额；迟到事件按已失效标记取消。
  for (const entry of pendingDownloads.values()) entry.expired = true;
  prunePendingDownloads();
  for (const notification of notifications.values()) notification.close();
  notifications.clear();
  notified.clear();
}

function clearOfflineExpiry() {
  clearTimeout(offlineExpiryTimer);
  offlineExpiryTimer = undefined;
  offlineDeadline = undefined;
}

function expireOfflineBinding() {
  if (offlineDeadline === undefined || Date.now() < offlineDeadline) return false;
  clearAccountBinding();
  return true;
}

function scheduleOfflineExpiry(deadline) {
  clearOfflineExpiry();
  offlineDeadline = deadline;
  const timer = setTimeout(() => {
    if (offlineExpiryTimer !== timer) return;
    if (!expireOfflineBinding()) scheduleOfflineExpiry(deadline);
  }, Math.max(1, deadline - Date.now()));
  offlineExpiryTimer = timer;
}

function clearAccountBinding() {
  accountGeneration++;
  binding?.controller.abort();
  binding = undefined;
  clearOfflineExpiry();
  clearAccountResources();
  activeAccount = undefined;
  cacheContext = undefined;
  localStore.meta('account:' + backendOrigin, null);
}

async function bindCacheAccount(context) {
  const expectedScope = context === undefined ? undefined : requireCache(context);
  if (binding) {
    if (binding.context === context) return binding.result;
    // 显式登录/启动可以盖过后台核验，但后台不能覆盖正在改变身份的操作。
    if (context !== undefined) return undefined;
    binding.controller.abort();
  }
  const job = { context, controller: new AbortController() };
  binding = job;
  const generation = accountGeneration;
  const current = () => job === binding && generation === accountGeneration
    && (context === undefined || context === cacheContext);
  job.result = (async () => {
    try {
      const authOrigin = appServer?.origin || (mainWindow ? new URL(mainWindow.webContents.getURL()).origin : backendOrigin);
      const response = await require('electron').session.defaultSession.fetch(authOrigin + '/api/employee/auth/me', {
        credentials: 'include', headers: { 'X-Workforce-Client': 'desktop' }, redirect: 'error',
        signal: AbortSignal.any([job.controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!current()) return undefined;
      if (response.status === 401 || response.status === 403) {
        clearAccountBinding();
        return null;
      }
      if (!response.ok) throw new Error('服务不可用');
      const envelope = JSON.parse((await response.text()).replace(/("userId"\s*:\s*)(\d{16,})/g, '$1"$2"'));
      const user = envelope.data;
      if (envelope.code !== 0 || user?.userId == null) throw new Error('会话无效');
      if (!current()) return undefined;
      const scope = createHash('sha256').update(`${backendOrigin}\n${user.tenantId ?? 'default'}\n${user.userId}`).digest('hex');
      if (expectedScope && scope !== expectedScope) {
        clearAccountBinding();
        return null;
      }
      if (activeAccount?.scope !== scope) { clearAccountResources(); cacheContext = randomUUID(); }
      clearOfflineExpiry();
      activeAccount = { scope, user, verifiedAt: Date.now() };
      localStore.meta('account:' + backendOrigin, activeAccount);
      return { user, offline: false };
    } catch {
      if (!current()) return undefined;
      const saved = localStore.meta('account:' + backendOrigin);
      if (!saved || !Number.isFinite(saved.verifiedAt)
        || Date.now() >= saved.verifiedAt + SESSION_MAX_AGE_MS
        || (activeAccount && activeAccount.scope !== saved.scope)) {
        clearAccountBinding();
        return null;
      }
      if (activeAccount?.scope !== saved.scope) { clearAccountResources(); cacheContext = randomUUID(); }
      activeAccount = saved;
      scheduleOfflineExpiry(saved.verifiedAt + SESSION_MAX_AGE_MS);
      return { user: saved.user, offline: true };
    }
  })();
  try { return await job.result; } finally { if (binding === job) binding = undefined; }
}

async function checkAccountConnectivity(context, offlineHint, urgent) {
  requireCache(context);
  if (binding?.context === context) return binding.result;
  const offline = offlineDeadline !== undefined;
  const now = Date.now();
  const last = lastConnectivityProbe;
  const sameHint = last?.context === context && last.offlineHint === offlineHint;
  const needsProbe = urgent || offlineHint !== offline
    || (offline ? !last || now - last.at >= CONNECTIVITY_PROBE_INTERVAL_MS
      : now - activeAccount.verifiedAt >= ONLINE_RECHECK_INTERVAL_MS);
  if (!needsProbe) return { user: activeAccount.user, offline };
  if (sameHint && now - last.at < 1500 && (!urgent || last.urgent)) return undefined;
  lastConnectivityProbe = { context, offlineHint, urgent, at: now };
  return bindCacheAccount(context);
}

function requireCache(context) {
  expireOfflineBinding();
  if (!context || cacheContext !== context || !activeAccount) throw new Error('本地账号已切换，请重新加载');
  return activeAccount.scope;
}

function handle(channel, callback, options = {}) {
  ipcMain.handle(channel, (event, ...args) => {
    const fromViewer = event.sender === imageViewerWindow?.webContents;
    const allowed = options.viewerOnly ? fromViewer : event.sender === mainWindow?.webContents || (options.viewer === true && fromViewer);
    if (!allowed || event.senderFrame && event.senderFrame !== event.sender.mainFrame) throw new Error('调用来源无效');
    if (expireOfflineBinding() && fromViewer) throw new Error('调用来源无效');
    return callback(event, ...args);
  });
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
}

function syncTray() {
  if (preferences.get().closeBehavior === 'background' && process.platform !== 'darwin') {
    if (tray) return;
    tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }));
    tray.setToolTip('workforce');
    tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开 workforce', click: showWindow }, { label: '退出', click: () => app.quit() }]));
    tray.on('double-click', showWindow);
  } else if (tray) { tray.destroy(); tray = undefined; }
}

function saveWindowState() {
  clearTimeout(saveWindowTimer);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { preferences.update({ windowState: { ...mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() } }); }
  catch { console.error('窗口状态保存失败'); }
}

function settingsResponse() {
  return { ...preferences.get(), themeConfigured: preferences.themeConfigured, canLaunchAtLogin: app.isPackaged && ['darwin', 'win32'].includes(process.platform), notificationsSupported: Notification.isSupported() };
}

async function persistSessionCookies(webContents) {
  // 服务端 SESSION 默认仅存活到浏览器退出；桌面端按服务端 7 天滑动会话持久化。
  // 不在 SQLite 或业务存储中保存密码、Session ID 等认证信息。
  const cookies = await webContents.session.cookies.get({ name: 'SESSION' });
  const now = Date.now() / 1000;
  await Promise.all(cookies
    .map((cookie) => webContents.session.cookies.set({
      url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      expirationDate: now + SESSION_MAX_AGE_SECONDS,
    })));
}

async function createWindow() {
  const saved = preferences.get().windowState;
  mainWindow = new BrowserWindow({
    ...windowBounds(saved, screen.getAllDisplays().map((display) => display.workArea)),
    minWidth: 960,
    minHeight: 640,
    title: 'workforce',
    icon: iconPath,
    backgroundColor: '#edf1f7',
    show: false,
    // macOS 使用系统绘制的内嵌红绿灯，业务页面不提供仿造控件。
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.once('ready-to-show', () => {
    if (saved?.maximized) mainWindow.maximize();
    mainWindow.show();
  });
  for (const event of ['move', 'resize', 'maximize', 'unmaximize']) {
    mainWindow.on(event, () => { clearTimeout(saveWindowTimer); saveWindowTimer = setTimeout(saveWindowState, 250); });
  }
  mainWindow.on('close', (event) => {
    saveWindowState();
    if (quitting) return;
    event.preventDefault();
    if (preferences.get().closeBehavior === 'background') mainWindow.hide();
    else app.quit();
  });
  const renewSession = () => {
    void persistSessionCookies(mainWindow.webContents).catch(() => undefined);
  };
  mainWindow.webContents.on('did-finish-load', renewSession);
  mainWindow.webContents.session.webRequest.onCompleted(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*'] }, renewSession);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    if (target.origin === new URL(mainWindow.webContents.getURL()).origin && /\/api\/employee\/(files|im\/attachments|workflow\/attachments)\/download\//.test(target.pathname)) {
      let pending;
      try { pending = queuePendingDownload(target.href, {}); }
      catch { return { action: 'deny' }; }
      try { mainWindow.webContents.downloadURL(pending.url, { headers: { 'X-Workforce-Client': 'desktop' } }); }
      catch { removePendingDownload(pending); return { action: 'deny' }; }
      return { action: 'deny' };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  // 默认通过同一 HTTP 源加载，沿用服务端 Cookie、CSRF 与 WebSocket 鉴权。
  await mainWindow.loadURL(appServer?.origin || process.env.HUB_WEB_URL || 'http://127.0.0.1:5174');
}

function normalizeImageViewerPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('图片参数无效');
  const conversationId = String(payload.conversationId ?? '');
  if (!/^\d{1,20}$/.test(conversationId)) throw new Error('图片参数无效');
  if (!Array.isArray(payload.images) || !payload.images.length || payload.images.length > 2000) throw new Error('图片参数无效');
  const images = payload.images.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('图片参数无效');
    const messageId = String(item.messageId ?? '');
    const attachmentRefId = String(item.attachmentRefId ?? '');
    if (!/^\d{1,20}$/.test(messageId) || !/^\d{1,20}$/.test(attachmentRefId)) throw new Error('图片参数无效');
    const fileName = typeof item.fileName === 'string' && item.fileName.trim() && item.fileName.length <= 200 && !/[\u0000-\u001f]/.test(item.fileName)
      ? item.fileName.trim() : '图片';
    const normalized = { messageId, attachmentRefId, fileName };
    if (Number.isSafeInteger(item.fileSize) && item.fileSize > 0) normalized.fileSize = item.fileSize;
    return normalized;
  });
  const index = Number.isSafeInteger(payload.index) && payload.index >= 0 && payload.index < images.length ? payload.index : 0;
  return { conversationId, index, images };
}

async function openImageViewer(payload) {
  const normalized = normalizeImageViewerPayload(payload);
  if (!activeAccount) await bindCacheAccount();
  requireCache(cacheContext);
  imageViewerData = normalized;
  const revision = ++imageViewerRevision;
  const url = new URL('/image-viewer.html', appServer?.origin || process.env.HUB_WEB_URL || 'http://127.0.0.1:5174').href;
  if (imageViewerWindow && !imageViewerWindow.isDestroyed()) {
    const viewer = imageViewerWindow;
    try { await viewer.loadURL(url); }
    catch (error) {
      if (revision !== imageViewerRevision || viewer.isDestroyed()) return true;
      throw error;
    }
    if (revision !== imageViewerRevision || viewer.isDestroyed()) return true;
    if (viewer.isMinimized()) viewer.restore();
    viewer.show();
    viewer.focus();
    return true;
  }
  const width = 960, height = 700;
  const options = {
    width, height, minWidth: 480, minHeight: 360,
    title: '图片查看', icon: iconPath,
    backgroundColor: '#14171c',
    show: false,
    // macOS 沿用系统红绿灯；Windows 用覆盖式原生窗口按钮；其他平台保留系统边框
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' }
      : process.platform === 'win32'
        ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#14171c', symbolColor: '#e9edf2', height: 40 } }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getNormalBounds() : null;
  if (parent) {
    const area = screen.getDisplayMatching(parent).workArea;
    options.width = Math.min(width, area.width);
    options.height = Math.min(height, area.height);
    options.x = Math.max(area.x, Math.min(Math.round(parent.x + (parent.width - options.width) / 2), area.x + area.width - options.width));
    options.y = Math.max(area.y, Math.min(Math.round(parent.y + (parent.height - options.height) / 2), area.y + area.height - options.height));
  }
  const viewer = new BrowserWindow(options);
  imageViewerWindow = viewer;
  imageViewerRequests = new AbortController();
  viewer.once('ready-to-show', () => { if (!viewer.isDestroyed()) viewer.show(); });
  viewer.on('closed', () => {
    if (imageViewerWindow === viewer) closeImageViewer(false);
  });
  viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  viewer.webContents.on('will-navigate', (event, target) => {
    if (target !== url) event.preventDefault();
  });
  try { await viewer.loadURL(url); }
  catch (error) {
    if (revision !== imageViewerRevision || viewer.isDestroyed()) return true;
    viewer.close();
    throw error;
  }
  return true;
}

async function saveViewerImage(payload) {
  const viewer = imageViewerWindow;
  const signal = imageViewerRequests.signal;
  const context = cacheContext;
  requireCache(context);
  if (!payload || typeof payload !== 'object') throw new Error('图片参数无效');
  const match = typeof payload.dataUrl === 'string' && payload.dataUrl.length <= 90 * 1024 * 1024 && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(payload.dataUrl);
  if (!match) throw new Error('图片数据无效');
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error('图片过大');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const rawName = typeof payload.fileName === 'string' ? payload.fileName : '图片';
  const base = rawName.replace(/\.[^.]{1,8}$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 80) || '图片';
  const defaultDirectory = preferences.get().downloadDirectory;
  fs.mkdirSync(defaultDirectory, { recursive: true });
  const result = await dialog.showSaveDialog(viewer, {
    title: '导出当前视图',
    defaultPath: path.join(defaultDirectory, `${base}.${ext}`),
    filters: [{ name: ext === 'png' ? 'PNG 图片' : ext === 'jpg' ? 'JPEG 图片' : 'WebP 图片', extensions: [ext] }],
  });
  if (result.canceled || !result.filePath) return { saved: false };
  if (signal.aborted || viewer.isDestroyed()) return { saved: false };
  requireCache(context);
  const temporary = result.filePath + '.' + randomUUID() + '.part';
  try {
    await fs.promises.writeFile(temporary, bytes, { flag: 'wx', signal });
    if (signal.aborted) return { saved: false };
    requireCache(context);
    await fs.promises.rename(temporary, result.filePath);
    return { saved: true, path: result.filePath };
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function saveViewerOriginal(payload) {
  const viewer = imageViewerWindow;
  const signal = imageViewerRequests.signal;
  const context = cacheContext;
  requireCache(context);
  if (!payload || typeof payload.url !== 'string') throw new Error('图片地址无效');
  const origin = new URL(mainWindow.webContents.getURL()).origin;
  const url = new URL(payload.url, origin);
  if (url.origin !== origin || url.search || url.hash || url.username || url.password
    || !/^\/api\/employee\/im\/attachments\/download\/IMDL[0-9]{1,20}$/.test(url.pathname)) {
    throw new Error('图片地址无效');
  }
  const name = typeof payload.fileName === 'string'
    ? payload.fileName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 180) : '';
  const dir = preferences.get().downloadDirectory;
  fs.mkdirSync(dir, { recursive: true });
  const result = await dialog.showSaveDialog(viewer, {
    title: '保存原图',
    defaultPath: path.join(dir, !name || name === '.' || name === '..' ? '原图' : name),
  });
  if (result.canceled || !result.filePath || viewer.isDestroyed()) return { saved: false };
  requireCache(context);
  const temporary = result.filePath + '.' + randomUUID() + '.part';
  try {
    const response = await require('electron').session.defaultSession.fetch(url.href, {
      credentials: 'include', headers: { 'X-Workforce-Client': 'desktop' }, redirect: 'error', signal,
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('image/')) {
      await response.body?.cancel();
      throw new Error('原图下载失败，请重试');
    }
    await pipeline(response.body, fs.createWriteStream(temporary, { flags: 'wx' }), { signal });
    if (signal.aborted || viewer.isDestroyed()) return { saved: false };
    requireCache(context);
    await fs.promises.rename(temporary, result.filePath);
    return { saved: true, path: result.filePath };
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock.setIcon(iconPath);
  preferences = new Preferences(path.join(app.getPath('userData'), 'preferences.json'), app.getPath('downloads'));
  backendOrigin = new URL(preferences.get().serverUrl).origin;
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  diagnostics = new Diagnostics(path.join(app.getPath('userData'), 'logs'));
  diagnostics.write('info', 'app-start', app.getVersion?.() || 'development');
  assets = new AssetCache(path.join(app.getPath('userData'), 'asset-cache'));
  transfers = new Transfers(path.join(app.getPath('userData'), 'transfers'));
  downloads = new Downloads(transfers);
  handle('transfers:stage', (_event, context, id, bytes, metadata) => transfers.stage(requireCache(context), id, bytes, metadata));
  handle('transfers:list', (_event, context) => transfers.list(requireCache(context)).filter(row => row.direction !== 'download'));
  handle('transfers:read', (_event, context, id) => transfers.read(requireCache(context), id));
  handle('transfers:status', (_event, context, id, status) => transfers.status(requireCache(context), id, status));
  handle('transfers:discard', (_event, context, id) => transfers.discard(requireCache(context), id));
  handle('downloads:list', (_event, context) => {
    const scope = requireCache(context);
    const rows = downloads.list(scope);
    const starting = new Set([...retryClaims.values()].filter(claim => claim.scope === scope && claim.session === downloadSession && claim.started).map(claim => claim.retryOf));
    return starting.size ? rows.map(row => starting.has(row.id) ? { ...row, status: 'starting', error: undefined } : row) : rows;
  });
  handle('downloads:control', (_event, context, id, action) => downloads.control(requireCache(context), id, action));
  handle('downloads:discard', (_event, context, id) => downloads.discard(requireCache(context), id));
  handle('downloads:open', async (_event, context, id, location) => {
    const target = downloads.completed(requireCache(context), id);
    if (!fs.existsSync(target)) throw new Error('下载文件已移动或删除');
    if (location) shell.showItemInFolder(target);
    else { const error = await shell.openPath(target); if (error) throw new Error('文件打开失败'); }
  });
  localStore = new LocalStore(path.join(app.getPath('userData'), 'local.sqlite'));
  powerMonitor.on('resume', expireOfflineBinding);
  if (localStore.recovered) diagnostics.write('warn', 'local-database-recovered', '原文件已隔离保留');
  process.on?.('uncaughtExceptionMonitor', (error) => diagnostics.write('error', 'uncaught-exception', error.name));
  app.on('render-process-gone', (_event, _contents, details) => diagnostics.write('error', 'renderer-gone', details.reason));
  app.on('child-process-gone', (_event, details) => diagnostics.write('error', 'child-gone', details.reason));
  handle('diagnostics:error', (_event, kind) => diagnostics.write('error', 'renderer-error', ['error', 'unhandledrejection'].includes(kind) ? kind : 'unknown'), { viewer: true });
  handle('image-viewer:open', (_event, payload) => openImageViewer(payload));
  handle('image-viewer:initial', () => imageViewerData, { viewerOnly: true });
  handle('image-viewer:close', () => closeImageViewer(), { viewerOnly: true });
  handle('image-viewer:save-original', (_event, payload) => saveViewerOriginal(payload), { viewerOnly: true });
  handle('image-viewer:save', (_event, payload) => saveViewerImage(payload), { viewerOnly: true });
  handle('diagnostics:export', async () => {
    const result = await dialog.showSaveDialog(mainWindow, { title: '导出诊断日志', defaultPath: path.join(app.getPath('downloads'), 'workforce-diagnostics.log') });
    if (!result.canceled && result.filePath) { diagnostics.export(result.filePath); return true; }
    return false;
  });
  handle('storage:stats', (_event, context) => {
    const business = context ? localStore.stats(requireCache(context)) : { entries: 0, bytes: 0, drafts: 0, pending: 0 };
    let databaseBytes = 0;
    for (const file of ['local.sqlite', 'local.sqlite-wal', 'messages.sqlite', 'messages.sqlite-wal']) {
      try { databaseBytes += fs.statSync(path.join(app.getPath('userData'), file)).size; } catch { /* 尚无缓存 */ }
    }
    return { ...business, databaseBytes, mediaBytes: assets.bytes(), logBytes: diagnostics.bytes(), transferBytes: context ? transfers.bytes(requireCache(context)) : 0, recovered: Boolean(localStore.recovered) };
  });
  handle('storage:clear', async (_event, context) => {
    localStore.clearCache(requireCache(context)); assets.clear();
    await require('electron').session.defaultSession.clearCache();
    diagnostics.write('info', 'cache-cleared');
  });
  handle('storage:open-downloads', async () => { fs.mkdirSync(preferences.get().downloadDirectory, { recursive: true }); return shell.openPath(preferences.get().downloadDirectory); });
  handle('media:get', async (event, context, key, rawUrl, reportMissing) => {
    const signal = event.sender === imageViewerWindow?.webContents ? imageViewerRequests?.signal : undefined;
    const scope = requireCache(context);
    if (typeof key !== 'string' || key.length > 512) throw new Error('媒体标识无效');
    const cached = assets.get(scope, key);
    if (!rawUrl) return cached ? `data:${cached.mime};base64,${cached.base64}` : null;
    const url = new URL(rawUrl, mainWindow.webContents.getURL());
    if (!['http:', 'https:'].includes(url.protocol) || ![new URL(mainWindow.webContents.getURL()).origin, backendOrigin].includes(url.origin)) throw new Error('媒体地址无效');
    try {
      const response = await require('electron').session.defaultSession.fetch(url.href, { headers: { 'X-Workforce-Client': 'desktop' }, redirect: 'error', signal });
      if ([401, 403, 404].includes(response.status)) {
        if (cacheContext !== context || signal?.aborted) return null;
        assets.remove(scope, key);
        // 仅显式区分资源缺失；无权限、失效会话和网络错误不能触发原图回退。
        return reportMissing === true && response.status === 404 ? 404 : null;
      }
      if (!response.ok) throw new Error('媒体获取失败');
      if (Number(response.headers.get('content-length')) > 15 * 1024 * 1024) throw new Error('媒体过大');
      const reader = response.body.getReader(), chunks = []; let bytes = 0;
      while (true) { const item = await reader.read(); if (item.done) break; bytes += item.value.length; if (bytes > 15 * 1024 * 1024) { await reader.cancel(); throw new Error('媒体过大'); } chunks.push(item.value); }
      requireCache(context);
      // 头像缩略图票可能直接返回原图，不让原图占用后续缩略图的缓存键。
      const originalAvatar = /^avatar:\d+:THUMB$/.test(key) && response.headers.get('X-Workforce-Avatar-Variant') === 'ORIGINAL';
      const cacheKey = originalAvatar ? key.slice(0, -':THUMB'.length) : key;
      const entry = assets.put(scope, cacheKey, Buffer.concat(chunks), response.headers.get('content-type')?.split(';')[0]);
      return `data:${entry.mime};base64,${entry.base64}`;
    } catch { return !signal?.aborted && cacheContext === context && cached ? `data:${cached.mime};base64,${cached.base64}` : null; }
  }, { viewer: true });
  handle('cache:bind-account', () => bindCacheAccount());
  handle('cache:context', () => cacheContext ?? null, { viewer: true });
  handle('cache:logout', async () => {
    clearAccountBinding();
    const cookies = require('electron').session.defaultSession.cookies;
    for (const cookie of await cookies.get({ name: 'SESSION' })) {
      await cookies.remove(`${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`, 'SESSION');
    }
  });
  handle('cache:get', (_event, context, key) => localStore.get(requireCache(context), String(key)));
  handle('cache:put', (_event, context, key, value) => {
    if (typeof key !== 'string' || !key.startsWith('/api/employee/') || /auth|token|ticket|download/i.test(key)) throw new Error('不允许缓存此接口');
    localStore.put(requireCache(context), key, value);
  });
  handle('cache:invalidate', (_event, context, prefix) => localStore.invalidate(requireCache(context), String(prefix)));
  handle('cache:draft', (_event, context, key, value) => localStore.draft(requireCache(context), String(key), value));
  handle('cache:read-draft', (_event, context, key) => localStore.readDraft(requireCache(context), String(key)));
  handle('cache:stats', (_event, context) => localStore.stats(requireCache(context)));
  handle('cache:queue', (_event, context) => localStore.queue(requireCache(context)));
  handle('cache:enqueue', (_event, context, operation) => {
    if (!operation || typeof operation.id !== 'string' || !['POST', 'PUT', 'DELETE'].includes(operation.method) || !/^\/api\/employee\/(personal-todos(?:\/[^/?]+(?:\/(?:complete|reopen))?)?|im\/conversations\/\d+\/(?:messages|read-position)|notifications(?:\/\d+\/read|\/read-all))$/.test(operation.path)) throw new Error('此操作不支持离线同步');
    localStore.enqueue(requireCache(context), operation);
  });
  handle('cache:queue-state', (_event, context, id, state, error) => {
    if (!['pending', 'conflict', 'error', 'done'].includes(state)) throw new Error('同步状态无效');
    localStore.queueState(requireCache(context), id, state, typeof error === 'string' ? error.slice(0, 300) : null);
  });
  handle('cache:discard-operations', (_event, context, ids) => localStore.discardOperations(requireCache(context), ids));
  if (app.isPackaged) appServer = await startAppServer({ root: path.join(__dirname, '..', 'dist'), backend: preferences.get().serverUrl });
  syncTray();
  const session = require('electron').session.defaultSession;
  session.on('will-download', (_event, item) => {
    try {
      prunePendingDownloads();
      const token = extractDispatchToken(item);
      let pending;
      if (token !== null) {
        pending = token ? pendingDownloads.get(token) : undefined;
        if (!pending) {
          item.cancel();
          return;
        }
        pendingDownloads.delete(token);
        releaseRetryClaim(pending.claim);
        if (pending.expired || pending.session !== downloadSession || pending.scope !== activeAccount?.scope) {
          item.cancel();
          return;
        }
      }
      const target = downloadPath(preferences.get().downloadDirectory, item.getFilename(), downloadPaths);
      const owner = {};
      downloadPaths.set(target, owner);
      item.once('done', () => { if (downloadPaths.get(target) === owner) downloadPaths.delete(target); });
      item.setSavePath(target);
      if (activeAccount) downloads.attach(activeAccount.scope, item, pending?.metadata);
    }
    catch (error) {
      item.cancel();
      const message = error && /下载任务|下载已|传输可以重试/.test(error.message || '') ? error.message : '下载目录不可写，请在设置中更改目录';
      dialog.showErrorBox('下载失败', message);
    }
  });
  handle('settings:get', () => settingsResponse());
  handle('settings:update', (_event, patch) => {
    if (!patch || Object.keys(patch).some((key) => ['windowState', 'downloadDirectory', 'canLaunchAtLogin', 'notificationsSupported', 'themeConfigured'].includes(key))) throw new Error('配置字段不可修改');
    if ('launchAtLogin' in patch && !settingsResponse().canLaunchAtLogin) throw new Error('开机启动仅支持安装版');
    const previous = preferences.get();
    preferences.update(patch);
    try {
      if ('launchAtLogin' in patch) app.setLoginItemSettings({ openAtLogin: patch.launchAtLogin });
    } catch (error) { preferences.update(previous); throw error; }
    syncTray();
    if (!preferences.get().desktopNotifications || isQuietTime(preferences.get()) || !preferences.get().messagePreview) for (const n of notifications.values()) n.close();
    return settingsResponse();
  });
  handle('settings:choose-download-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '下载文件保存到', defaultPath: preferences.get().downloadDirectory, properties: ['openDirectory', 'createDirectory'] });
    if (!result.canceled && result.filePaths[0]) {
      fs.accessSync(result.filePaths[0], fs.constants.W_OK);
      preferences.update({ downloadDirectory: result.filePaths[0] });
    }
    return settingsResponse();
  });
  handle('desktop:dismiss-notifications', () => {
    for (const n of notifications.values()) n.close();
    notifications.clear(); notified.clear();
  });
  const notifyDesktop = (payload) => {
    const settings = preferences.get();
    if (!settings.desktopNotifications || isQuietTime(settings) || !Notification.isSupported() || mainWindow.isFocused()) return false;
    if (!payload || typeof payload.id !== 'string' || typeof payload.title !== 'string' || typeof payload.body !== 'string' || typeof payload.route !== 'string') throw new Error('通知格式无效');
    if (!/^\/(messages\/\d+|notifications|todos(?:\?todoId=\d+)?)$/.test(payload.route)) throw new Error('通知跳转无效');
    if (notified.has(payload.id)) return false;
    const notification = new Notification({ title: settings.messagePreview ? payload.title.slice(0, 100) : 'workforce', body: settings.messagePreview ? payload.body.slice(0, 300) : '你收到一条新通知', silent: !settings.notificationSound, icon: iconPath });
    notification.on('click', () => { showWindow(); mainWindow.webContents.send('desktop:navigate', payload.route); });
    notification.on('close', () => notifications.delete(payload.id));
    notification.on('failed', () => notifications.delete(payload.id));
    notified.add(payload.id);
    if (notified.size > 500) notified.delete(notified.values().next().value);
    notifications.set(payload.id, notification);
    notification.show();
    return true;
  };
  handle('desktop:notify', (_event, payload) => notifyDesktop(payload));
  function checkReminders() {
    if (expireOfflineBinding() || !remindersOffline || !activeAccount) return;
    const key = 'reminders-delivered';
    const delivered = new Set(localStore.readDraft(activeAccount.scope, key) || []);
    const todos = localStore.get(activeAccount.scope, '/api/employee/personal-todos')?.value || [];
    for (const todo of dueReminders(todos, delivered)) {
      const id = `${todo.todoId}:${todo.reminderAt}`;
      if (notifyDesktop({ id: `reminder:${id}`, title: '待办提醒', body: todo.title, route: `/todos?todoId=${todo.todoId}` })) delivered.add(id);
    }
    localStore.draft(activeAccount.scope, key, [...delivered].slice(-500));
  }
  const updateReminderConnectivity = (result) => {
    if (result) { remindersOffline = result.offline; checkReminders(); }
    return result;
  };
  handle('reminders:check', async (_event, context, offline) =>
    updateReminderConnectivity(await checkAccountConnectivity(context, offline === true, false)));
  handle('cache:connectivity', async (_event, userId, loginName, offline, urgent) => {
    const user = activeAccount?.user;
    if (!user || !cacheContext || String(user.userId) !== userId || user.loginName !== loginName) return null;
    return updateReminderConnectivity(await checkAccountConnectivity(cacheContext, offline === true, urgent === true));
  });
  reminderTimer = setInterval(checkReminders, 30000); reminderTimer.unref();
  handle('desktop:download', async (event, rawUrl, metadata, context) => {
    const url = new URL(rawUrl, mainWindow.webContents.getURL());
    const origin = new URL(mainWindow.webContents.getURL()).origin;
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('下载地址无效');
    if (!/^\/api\/employee\/(files|im\/attachments|workflow\/attachments)\/download\//.test(url.pathname)) throw new Error('下载地址无效');
    const parsed = {};
    if (metadata && /^\d+$/.test(String(metadata.attachmentRefId))) parsed.attachmentRefId = String(metadata.attachmentRefId);
    if (metadata && typeof metadata.retryOf === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(metadata.retryOf)) parsed.retryOf = metadata.retryOf;
    const scope = context !== undefined ? requireCache(context) : activeAccount?.scope;
    const session = downloadSession;
    if (!scope) throw new Error('本地账号已切换，请重新加载');
    let claim;
    if (parsed.retryOf) {
      ensurePendingDownloadCapacity();
      claim = acquireRetryClaim(scope, session, parsed.retryOf);
      try {
        await downloads.prepareRetry(scope, parsed.retryOf);
        const currentScope = context !== undefined ? requireCache(context) : activeAccount?.scope;
        if (currentScope !== scope || downloadSession !== session) throw new Error('本地账号已切换，请重新加载');
        if (retryClaims.get(claim.key) !== claim) throw new Error('下载启动已超时，请重试');
      } catch (error) {
        releaseRetryClaim(claim);
        throw error;
      }
    }
    let pending;
    try { pending = queuePendingDownload(url.href, parsed, claim); }
    catch (error) {
      releaseRetryClaim(claim);
      throw error;
    }
    try { event.sender.downloadURL(pending.url, { headers: { 'X-Workforce-Client': 'desktop' } }); }
    catch (error) {
      removePendingDownload(pending);
      releaseRetryClaim(claim);
      throw error;
    }
  });
  store = new MessageStore(path.join(app.getPath('userData'), 'messages.sqlite'));
  handle('messages:list', (_event, userId, conversationId, options, context) =>
    String(userId) === String(activeAccount?.user.userId) ? store.list(context ? requireCache(context) : activeAccount.scope, String(conversationId), options) : []);
  handle('messages:save', (_event, userId, messages) =>
    String(userId) === String(activeAccount?.user.userId) ? store.save(activeAccount.scope, messages) : undefined);
  handle('messages:replace', (_event, context, conversationId, messages, range) => store.replace(requireCache(context), String(conversationId), messages, range));
  handle('messages:remove', (_event, context, messageId) => store.remove(requireCache(context), String(messageId)));
  handle('messages:clear', (_event, context, conversationId) => store.clear(requireCache(context), String(conversationId)));
  handle('files:write-local-upload', (_event, uploadPath, content) =>
    writeLocalUpload(uploadPath, content));
  // 仅本机显式指定输出路径时生成验收截图，不对渲染进程暴露此能力。
  if (process.env.HUB_DESKTOP_CAPTURE) {
    ipcMain.on('desktop:capture', async (event) => {
      const image = await mainWindow.webContents.capturePage();
      event.returnValue = image.toPNG().toString('base64');
    });
  }
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    else showWindow();
  });
}).catch((error) => {
  console.error('桌面应用启动失败', error);
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  quitting = true;
  saveWindowState();
  for (const n of notifications.values()) n.close();
});
app.on('will-quit', () => {
  clearInterval(reminderTimer);
  clearOfflineExpiry();
  clearRetryClaims();
  powerMonitor.removeListener('resume', expireOfflineBinding);
  appServer?.close(); localStore?.close(); store?.close();
});
