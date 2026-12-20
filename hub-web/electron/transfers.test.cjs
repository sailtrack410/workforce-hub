const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Transfers } = require('./transfers.cjs');
test('上传暂存重启可恢复、按账号隔离，成功释放正文并保留记录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-transfers-'));
  try {
    let files = new Transfers(dir); files.stage('a', 'id', [1, 2, 3], { fileName: 'test.txt', ownerType: 'PERSONAL_FILE' });
    files.status('a', 'id', 'failed'); files = new Transfers(dir);
    assert.equal(files.list('b').length, 0); assert.equal(files.list('a')[0].status, 'failed');
    assert.deepEqual(files.read('a', 'id').bytes, [1, 2, 3]); assert.equal(files.bytes('a'), 3);
    files.status('a', 'id', 'done'); assert.equal(files.bytes('a'), 0);
    assert.equal(files.list('a')[0].status, 'done');
    assert.throws(() => files.read('b', 'id')); files.discard('a', 'id'); assert.equal(files.list('a').length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('头像可暂存并在失败后恢复；完成释放文件，仍拒绝不支持的归属', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-avatar-'));
  try {
    const meta = { fileName: 'avatar.png', mimeType: 'image/png', ownerType: 'USER_AVATAR' };
    let files = new Transfers(dir);
    files.stage('a', 'avatar', [137, 80, 78, 71], meta);
    files.status('a', 'avatar', 'failed');
    files = new Transfers(dir);
    assert.equal(files.list('a')[0].ownerType, 'USER_AVATAR');
    assert.equal(files.list('a')[0].status, 'failed');
    assert.deepEqual(files.read('a', 'avatar').bytes, [137, 80, 78, 71]);
    assert.deepEqual(files.list('b'), []);
    files.status('a', 'avatar', 'done');
    assert.equal(files.bytes('a'), 0);
    assert.equal(fs.existsSync(files.file('a', 'avatar') + '.bin'), false);
    assert.throws(() => files.stage('a', 'other', [1], { ...meta, ownerType: 'UNSUPPORTED' }), /上传信息无效/);
    assert.equal(files.list('a').length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
