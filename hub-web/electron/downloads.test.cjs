const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Downloads } = require('./downloads.cjs'); const { Transfers } = require('./transfers.cjs');
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-downloads-'));
  try { const store = new Transfers(dir); run(new Downloads(store), store); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function item(name = '资料.pdf', savePath = '/downloads/资料.pdf') {
  const value = new EventEmitter(); value.paused = false; value.bytes = 25;
  Object.assign(value, { getFilename: () => name, getTotalBytes: () => 100, getReceivedBytes: () => value.bytes, getSavePath: () => savePath, isPaused: () => value.paused, canResume: () => true, pause: () => { value.paused = true; }, resume: () => { value.paused = false; }, cancel: () => value.emit('done', {}, 'cancelled') });
  return value;
}
test('下载跟踪真实字节，支持暂停继续，完成后按账号打开原路径', () => fixture((downloads, store) => {
  const source = item(); const id = downloads.attach('a', source, { attachmentRefId: '9007199254740993' });
  source.emit('updated', {}, 'progressing'); assert.equal(downloads.list('a')[0].received, 25);
  downloads.control('a', id, 'pause'); assert.equal(downloads.list('a')[0].status, 'paused');
  assert.throws(() => downloads.control('b', id, 'resume')); assert.equal(downloads.list('b').length, 0);
  downloads.control('a', id, 'resume'); source.bytes = 100; source.emit('done', {}, 'completed');
  assert.equal(downloads.list('a')[0].status, 'done'); assert.equal(downloads.completed('a', id), '/downloads/资料.pdf');
  assert.throws(() => downloads.completed('b', id)); assert.equal(store.bytes('a'), 0);
}));
test('重启后中断记录不能冒充正在下载，取消不删除已下载文件', () => fixture((downloads, store) => {
  const source = item(); const id = downloads.attach('a', source);
  assert.equal(new Downloads(store).list('a')[0].status, 'failed');
  assert.throws(() => downloads.discard('a', id)); downloads.control('a', id, 'cancel');
  assert.equal(downloads.list('a')[0].status, 'cancelled'); downloads.discard('a', id); assert.deepEqual(downloads.list('a'), []);
}));
test('中断重试取消旧任务未确认结束前不释放占用，确认结束后保留失败记录可再次重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-downloads-'));
  try {
    const store = new Transfers(dir); const downloads = new Downloads(store); const source = item();
    let cancelCalls = 0; source.cancel = () => { cancelCalls++; };
    const id = downloads.attach('a', source, { attachmentRefId: '1' });
    source.emit('updated', {}, 'interrupted');
    assert.equal(downloads.list('a')[0].status, 'failed');
    await assert.rejects(downloads.prepareRetry('a', id, { timeoutMs: 10 }), /未结束|仍在写入|稍后重试/);
    assert.equal(cancelCalls, 1);
    assert.deepEqual(downloads.list('a').map(row => [row.id, row.status]), [[id, 'failed']]);
    source.emit('done', {}, 'cancelled');
    assert.deepEqual(downloads.list('a').map(row => [row.id, row.status]), [[id, 'failed']]);
    await downloads.prepareRetry('a', id, { timeoutMs: 10 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('中断重试等待旧任务取消真正完成后再返回', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-downloads-'));
  try {
    const store = new Transfers(dir); const downloads = new Downloads(store); const source = item();
    let cancelCalls = 0; source.cancel = () => { cancelCalls++; setTimeout(() => source.emit('done', {}, 'cancelled'), 5); };
    const id = downloads.attach('a', source, { attachmentRefId: '1' });
    source.emit('updated', {}, 'interrupted');
    let settled = false;
    const pending = downloads.prepareRetry('a', id, { timeoutMs: 100 }).then(() => { settled = true; });
    assert.equal(cancelCalls, 1); assert.equal(settled, false);
    await pending; assert.equal(settled, true);
    assert.deepEqual(downloads.list('a').map(row => [row.id, row.status]), [[id, 'failed']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('退出清理保留失败状态，用户主动取消与迟到取消回调不改变失败语义', () => fixture((downloads, store) => {
  const failed = item('failed.txt', '/downloads/failed.txt'); const failedId = downloads.attach('a', failed);
  failed.emit('updated', {}, 'interrupted');
  const active = item('active.txt', '/downloads/active.txt'); const activeId = downloads.attach('a', active);
  downloads.control('a', activeId, 'cancel');
  const expected = { [failedId]: 'failed', [activeId]: 'cancelled' };
  assert.deepEqual(Object.fromEntries(downloads.list('a').map(row => [row.id, row.status])), expected);
  downloads.cancelAll();
  assert.deepEqual(Object.fromEntries(downloads.list('a').map(row => [row.id, row.status])), expected);
  failed.emit('done', {}, 'cancelled');
  assert.deepEqual(Object.fromEntries(new Downloads(store).list('a').map(row => [row.id, row.status])), expected);
  assert.deepEqual(new Downloads(store).list('b'), []);
}));
