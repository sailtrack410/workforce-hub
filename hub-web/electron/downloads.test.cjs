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
function item() {
  const value = new EventEmitter(); value.paused = false; value.bytes = 25;
  Object.assign(value, { getFilename: () => '资料.pdf', getTotalBytes: () => 100, getReceivedBytes: () => value.bytes, getSavePath: () => '/downloads/资料.pdf', isPaused: () => value.paused, canResume: () => true, pause: () => { value.paused = true; }, resume: () => { value.paused = false; }, cancel: () => value.emit('done', {}, 'cancelled') });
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
