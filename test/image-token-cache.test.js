const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  readImageTokenCache,
  writeImageTokenCache,
  lookupCachedImageBlock,
  rememberCachedImageBlock,
  collectPreserveBlockIds,
  sha256File
} = require('../image-token-cache.js');

const {
  createImageUploadContext,
  tryReuseCachedImageBlock,
  placeImageAtPlaceholder
} = require('../image-upload-dedupe.js');

test('sha256File hashes file content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptf-cache-'));
  const filePath = path.join(dir, 'a.png');
  const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  fs.writeFileSync(filePath, content);

  const expected = crypto.createHash('sha256').update(content).digest('hex');
  const actual = await sha256File(filePath);
  assert.equal(actual, expected);
});

test('remember and lookup cached image block per docId', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptf-cache-'));
  let cache = readImageTokenCache(baseDir);

  cache = rememberCachedImageBlock(cache, 'doxcnDocA', 'abc123', {
    blockId: 'blkImg1',
    fileToken: 'boxcnToken1',
    width: 100,
    height: 50
  });
  writeImageTokenCache(cache, baseDir);

  const reloaded = readImageTokenCache(baseDir);
  const entry = lookupCachedImageBlock(reloaded, 'doxcnDocA', 'abc123');
  assert.equal(entry.blockId, 'blkImg1');
  assert.equal(entry.fileToken, 'boxcnToken1');
  assert.equal(entry.width, 100);
  assert.equal(lookupCachedImageBlock(reloaded, 'doxcnDocB', 'abc123'), null);
  assert.equal(lookupCachedImageBlock(reloaded, 'doxcnDocA', 'other'), null);
});

test('collectPreserveBlockIds gathers block ids for known hashes', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptf-cache-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptf-preserve-'));
  const filePath = path.join(dir, 'pic.png');
  fs.writeFileSync(filePath, Buffer.from('hello'));

  const hash = await sha256File(filePath);
  let cache = rememberCachedImageBlock({}, 'docX', hash, { blockId: 'blkKeep1' });
  writeImageTokenCache(cache, baseDir);

  const ids = await collectPreserveBlockIds('docX', [filePath], baseDir);
  assert.deepEqual([...ids], ['blkKeep1']);
});

test('tryReuseCachedImageBlock removes placeholder when image follows it', async () => {
  const deleted = [];
  const deps = {
    getBlock: async (docId, blockId) => {
      if (blockId === 'parent') {
        return { block_id: 'parent', children: ['ph', 'img'] };
      }
      if (blockId === 'img') {
        return { block_id: 'img', block_type: 27, parent_id: 'parent', image: { token: 'tok' } };
      }
      return null;
    },
    deleteChildByIndex: async (docId, parentId, index) => {
      deleted.push({ docId, parentId, index });
    }
  };

  const ok = await tryReuseCachedImageBlock(deps, 'doc1', 'parent', 'ph', 'img');
  assert.equal(ok, true);
  assert.deepEqual(deleted, [{ docId: 'doc1', parentId: 'parent', index: 0 }]);
});

test('placeImageAtPlaceholder reuses cached block without creating new block', async () => {
  const calls = [];
  const uploadCtx = createImageUploadContext('doxcnTest', os.tmpdir());
  uploadCtx.persistentCache = rememberCachedImageBlock({}, 'doxcnTest', 'hash-a', {
    blockId: 'blkCached',
    fileToken: 'tok1'
  });

  const deps = {
    getBlock: async (docId, blockId) => {
      if (blockId === 'parent') return { children: ['ph', 'blkCached'] };
      if (blockId === 'blkCached') {
        return { block_type: 27, parent_id: 'parent', image: { token: 'tok1' } };
      }
      return null;
    },
    deleteChildByIndex: async (...args) => calls.push(['delete', ...args]),
    createImageBlockAt: async () => {
      calls.push(['create']);
      return 'blkNew';
    },
    uploadImageMaterialToBlock: async () => {
      calls.push(['upload']);
      return 'tokNew';
    },
    sha256FileFn: async () => 'hash-a'
  };

  const result = await placeImageAtPlaceholder(
    deps,
    'doxcnTest',
    'parent',
    0,
    'ph',
    '/tmp/x.png',
    100,
    50,
    uploadCtx
  );

  assert.equal(result.reused, true);
  assert.equal(result.blockId, 'blkCached');
  assert.equal(uploadCtx.stats.reused, 1);
  assert.equal(uploadCtx.stats.uploaded, 0);
  assert.equal(calls.filter((c) => c[0] === 'create').length, 0);
  assert.equal(calls.filter((c) => c[0] === 'upload').length, 0);
});

test('placeImageAtPlaceholder uploads and caches blockId on miss', async () => {
  const uploadCtx = createImageUploadContext('doxcnNew', os.tmpdir());
  const deps = {
    getBlock: async () => ({ children: ['ph'] }),
    deleteChildByIndex: async () => {},
    createImageBlockAt: async () => 'blkNew',
    uploadImageMaterialToBlock: async () => 'tokNew',
    sha256FileFn: async () => 'hash-new'
  };

  const result = await placeImageAtPlaceholder(
    deps,
    'doxcnNew',
    'parent',
    0,
    'ph',
    '/tmp/z.png',
    300,
    90,
    uploadCtx
  );

  assert.equal(result.reused, false);
  assert.equal(result.blockId, 'blkNew');
  assert.equal(uploadCtx.stats.uploaded, 1);
  const entry = lookupCachedImageBlock(uploadCtx.persistentCache, 'doxcnNew', 'hash-new');
  assert.equal(entry.blockId, 'blkNew');
  assert.equal(entry.fileToken, 'tokNew');
});
