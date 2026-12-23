const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Downloads } = require('./downloads.cjs'); const { Transfers } = require('./transfers.cjs');
async function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-download-records-'));
  try { const store = new Transfers(dir); await run(new Downloads(store), store, dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function item(name = '资料.pdf', savePath = '/downloads/资料.pdf') {
  const value = new EventEmitter(); value.paused = false; value.bytes = 25;
  Object.assign(value, { getFilename: () => name, getTotalBytes: () => 100, getReceivedBytes: () => value.bytes, getSavePath: () => savePath, isPaused: () => value.paused, canResume: () => true, pause: () => { value.paused = true; }, resume: () => { value.paused = false; }, cancel: () => value.emit('done', {}, 'cancelled') });
  return value;
}
test('同一任务重试复用原记录，成功后只保留一条完成记录且重启后仍按实际路径打开', () => fixture((downloads, store) => {
  const first = item(); const id = downloads.attach('a', first, { attachmentRefId: '1' });
  first.emit('updated', {}, 'interrupted'); first.emit('done', {}, 'interrupted');
  assert.equal(downloads.list('a')[0].status, 'failed');
  const second = item('资料.pdf', '/downloads/资料 (1).pdf');
  const retryId = downloads.attach('a', second, { attachmentRefId: '1', retryOf: id });
  assert.equal(retryId, id);
  second.emit('updated', {}, 'progressing'); second.emit('done', {}, 'completed');
  assert.deepEqual(downloads.list('a').map(row => [row.id, row.status, row.savePath]), [[id, 'done', '/downloads/资料 (1).pdf']]);
  assert.equal(downloads.completed('a', id), '/downloads/资料 (1).pdf');
  const restarted = new Downloads(store);
  assert.deepEqual(restarted.list('a').map(row => [row.id, row.status, row.savePath]), [[id, 'done', '/downloads/资料 (1).pdf']]);
}));
test('多次失败后成功只保留一条完成记录，旧任务迟到回调不能覆盖新结果', () => fixture((downloads, store) => {
  const first = item(); const id = downloads.attach('a', first, { attachmentRefId: '1' });
  first.emit('updated', {}, 'interrupted'); first.emit('done', {}, 'interrupted');
  const second = item(); const secondId = downloads.attach('a', second, { attachmentRefId: '1', retryOf: id });
  assert.equal(secondId, id);
  second.emit('updated', {}, 'interrupted'); second.emit('done', {}, 'interrupted');
  const third = item('资料.pdf', '/downloads/实际目录/资料.pdf');
  const thirdId = downloads.attach('a', third, { attachmentRefId: '1', retryOf: id });
  assert.equal(thirdId, id);
  third.emit('updated', {}, 'progressing'); third.emit('done', {}, 'completed');
  const snapshot = JSON.stringify(downloads.list('a'));
  const originalNow = Date.now; let now = originalNow() + 5000; Date.now = () => now;
  try { first.emit('updated', {}, 'progressing'); first.emit('done', {}, 'failed'); second.emit('updated', {}, 'progressing'); second.emit('done', {}, 'completed'); }
  finally { Date.now = originalNow; }
  assert.equal(JSON.stringify(downloads.list('a')), snapshot);
  assert.deepEqual(downloads.list('a').map(row => [row.id, row.status, row.savePath]), [[id, 'done', '/downloads/实际目录/资料.pdf']]);
  assert.equal(new Downloads(store).list('a').length, 1);
}));
test('历史记录缺少重试字段仍能按任务身份归并，跨账号不读取或写回其他账号记录', async () => fixture(async (downloads, store) => {
  store.save('a', 'legacy-task', { id: 'legacy-task', direction: 'download', fileName: '旧文件.txt', fileSize: 10, status: 'failed', createdAt: 1 });
  await assert.rejects(downloads.prepareRetry('b', 'legacy-task'), /下载任务|不存在|不可用/);
  assert.deepEqual(downloads.list('b'), []);
  assert.equal(downloads.list('a')[0].status, 'failed');
  const next = item('旧文件.txt', '/downloads/旧文件.txt');
  assert.throws(() => downloads.attach('b', next, { attachmentRefId: '7', retryOf: 'legacy-task' }), /下载任务|账号|重试/);
  assert.deepEqual(downloads.list('b'), []);
  const retryId = downloads.attach('a', next, { attachmentRefId: '7', retryOf: 'legacy-task' });
  assert.equal(retryId, 'legacy-task');
  next.emit('done', {}, 'completed');
  assert.deepEqual(downloads.list('a').map(row => [row.id, row.status]), [['legacy-task', 'done']]);
  assert.deepEqual(new Downloads(store).list('b'), []);
  assert.equal(new Downloads(store).list('a')[0].status, 'done');
}));
test('Review03 已有 100 条较新的完成记录时，刚重试成功的旧任务仍应能打开并在重启后可见', async () => fixture(async (downloads, store) => {
  const id = 'early-failure';
  const row = { id, direction: 'download', attachmentRefId: '803', fileName: 'history.txt', status: 'failed', createdAt: 1, fileSize: 100 };
  store.save('a', id, row);
  for (let i = 0; i < 100; ++i) {
    const other = 'later-' + i;
    store.save('a', other, { ...row, id: other, attachmentRefId: String(900 + i), createdAt: 10 + i, status: 'done', fileName: other + '.txt' });
  }
  await downloads.prepareRetry('a', id);
  const next = item('history.txt', '/downloads/history.txt');
  downloads.attach('a', next, { attachmentRefId: row.attachmentRefId, retryOf: id });
  next.emit('done', {}, 'completed');
  const restarted = new Downloads(store);
  const current = downloads.list('a').filter(x => x.id === id);
  const persisted = restarted.list('a').filter(x => x.id === id);
  assert.deepEqual([current.length, persisted.length], [1, 1]);
  assert.equal(restarted.completed('a', id), '/downloads/history.txt');
  assert.equal(restarted.list('a').filter(x => x.status === 'done').length, 100);
}));

test('主动再次下载同一附件保持独立记录，重试不干扰其他下载和上传任务', () => fixture((downloads, store) => {
  store.stage('a', 'upload-1', [1, 2, 3], { fileName: '上传.txt', ownerType: 'PERSONAL_FILE' });
  const first = item(); const firstId = downloads.attach('a', first, { attachmentRefId: '1' });
  first.emit('updated', {}, 'interrupted'); first.emit('done', {}, 'interrupted');
  const other = item('其他.txt', '/downloads/其他.txt'); const otherId = downloads.attach('a', other, { attachmentRefId: '2' });
  downloads.control('a', otherId, 'pause'); assert.equal(downloads.list('a').find(row => row.id === otherId).status, 'paused');
  const retry = item('资料.pdf', '/downloads/资料.pdf'); const retryId = downloads.attach('a', retry, { attachmentRefId: '1', retryOf: firstId });
  assert.equal(retryId, firstId); retry.emit('done', {}, 'completed');
  downloads.control('a', otherId, 'resume'); other.emit('done', {}, 'completed');
  const independent = item(); const independentId = downloads.attach('a', independent, { attachmentRefId: '1' });
  assert.notEqual(independentId, firstId); independent.emit('done', {}, 'completed');
  assert.deepEqual(downloads.list('a').map(row => row.id).sort(), [firstId, otherId, independentId].sort());
  assert.equal(store.list('a').find(row => row.id === 'upload-1').status, 'pending');
}));

test('完成记录按最近完成保留 100 条，兼容旧字段且上传清理不影响下载历史', async () => fixture(async (downloads, store) => {
  for (let i = 0; i < 99; ++i) {
    const id = 'legacy-' + i;
    store.save('a', id, { id, direction: 'download', fileName: id + '.txt', status: 'done', createdAt: 10 + i, fileSize: 100 });
  }
  for (const id of ['retry-a', 'retry-b']) {
    store.save('a', id, { id, direction: 'download', fileName: id + '.txt', attachmentRefId: '1', status: 'failed', createdAt: 1, fileSize: 100 });
    await downloads.prepareRetry('a', id);
    const next = item(id + '.txt', '/downloads/' + id + '.txt');
    downloads.attach('a', next, { attachmentRefId: '1', retryOf: id });
    next.emit('done', {}, 'completed');
  }
  const restarted = new Downloads(store);
  const done = restarted.list('a').filter(row => row.status === 'done');
  assert.equal(done.length, 100);
  assert.ok(done.some(row => row.id === 'retry-a') && done.some(row => row.id === 'retry-b'));
  assert.equal(restarted.completed('a', 'retry-a'), '/downloads/retry-a.txt');
  assert.equal(restarted.completed('a', 'retry-b'), '/downloads/retry-b.txt');
  for (let i = 0; i < 102; ++i) {
    const id = 'upload-' + i;
    store.stage('a', id, [1, 2, 3], { fileName: id + '.txt', ownerType: 'PERSONAL_FILE' });
    store.status('a', id, 'done');
  }
  assert.equal(new Downloads(store).list('a').filter(row => row.status === 'done').length, 100);
  assert.equal(store.list('a').filter(row => row.direction !== 'download' && row.status === 'done').length, 100);
}));

test('PR24-R01 重试初次写盘失败后旧失败记录仍可手动重试', async () => fixture(async (downloads, store) => {
  const first = item();
  const id = downloads.attach('a', first, { attachmentRefId: '8100' });
  first.emit('done', {}, 'interrupted');
  await downloads.prepareRetry('a', id);
  const retry = item();
  const save = store.save;
  store.save = () => { throw new Error('simulated transient write failure'); };
  try { assert.throws(() => downloads.attach('a', retry, { attachmentRefId: '8100', retryOf: id }), /transient/); }
  finally { store.save = save; }
  retry.cancel();
  const result = { stored: store.list('a')[0].status, displayed: downloads.list('a')[0].status };
  let next = 'allowed';
  try { await downloads.prepareRetry('a', id); } catch (err) { next = err.message; }
  assert.deepEqual({ ...result, next }, { stored: 'failed', displayed: 'failed', next: 'allowed' });
}));


test('PR24-R01b 结束回调写盘失败时不虚报落盘且占用可释放', async () => fixture(async (downloads, store) => {
  const first = item();
  const id = downloads.attach('a', first, { attachmentRefId: '8200' });
  const save = store.save;
  store.save = () => { throw new Error('simulated completion write failure'); };
  try { first.emit('done', {}, 'completed'); }
  finally { store.save = save; }
  assert.equal(first.listenerCount('done'), 0);
  assert.equal(downloads.list('a').some(row => row.status === 'done'), false);
  assert.equal(store.list('a')[0].status, 'pending');
  assert.equal(downloads.active.has(id), false);
  assert.equal(downloads.list('a')[0].status, 'failed');
  assert.equal(await downloads.prepareRetry('a', id), undefined);
}));
