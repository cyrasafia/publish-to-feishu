const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parsePublishPath,
  resolvePublishPathFromInputs,
  resolvePublishTarget,
  extractWikiNodeTokenFromUrl
} = require('../publish-to-feishu.js');
const {
  buildCreateDocPayload,
  extractShareUrlFromObject,
  fallbackDocUrl
} = require('../feishu-doc-client.js');

test('parsePublishPath supports drive path', () => {
  const parsed = parsePublishPath('drive:fldcn123');
  assert.deepEqual(parsed, { mode: 'drive', folderToken: 'fldcn123' });
});

test('parsePublishPath supports wiki root path', () => {
  const parsed = parsePublishPath('wiki-root:7354839001');
  assert.deepEqual(parsed, { mode: 'wiki', spaceId: '7354839001', parentNodeToken: '' });
});

test('parsePublishPath supports wiki under path', () => {
  const parsed = parsePublishPath('wiki-under:wikcnABC');
  assert.deepEqual(parsed, { mode: 'wiki-under', nodeToken: 'wikcnABC' });
});

test('parsePublishPath supports wiki URL', () => {
  const parsed = parsePublishPath('https://foo.feishu.cn/wiki/wikcnXYZ');
  assert.deepEqual(parsed, { mode: 'wiki-under', nodeToken: 'wikcnXYZ' });
});

test('parsePublishPath rejects invalid values', () => {
  assert.throws(() => parsePublishPath('drive:'), /缺少 folder_token/);
  assert.throws(() => parsePublishPath('unknown:abc'), /不支持的路径格式/);
});

test('resolvePublishPathFromInputs uses CLI path first', () => {
  const value = resolvePublishPathFromInputs('drive:cliFolder', { default_publish_path: 'wiki-root:123' });
  assert.equal(value, 'drive:cliFolder');
});

test('resolvePublishPathFromInputs uses config path when CLI missing', () => {
  const value = resolvePublishPathFromInputs(null, { default_publish_path: 'wiki-root:123' });
  assert.equal(value, 'wiki-root:123');
});

test('resolvePublishPathFromInputs falls back to legacy flow', () => {
  const value = resolvePublishPathFromInputs(null, {});
  assert.equal(value, '');
});

test('resolvePublishTarget keeps legacy folder token behavior', async () => {
  const target = await resolvePublishTarget({
    publishPathValue: '',
    explicitFolderToken: null,
    config: { default_folder_token: 'fldcnLegacy' },
    fetchWikiNode: false
  });
  assert.deepEqual(target, { mode: 'drive', folderToken: 'fldcnLegacy' });
});

test('resolvePublishTarget default behavior sends empty folder token', async () => {
  const target = await resolvePublishTarget({
    publishPathValue: '',
    explicitFolderToken: null,
    config: {},
    fetchWikiNode: false
  });
  assert.deepEqual(target, { mode: 'wiki', spaceId: 'my_library', parentNodeToken: '' });
});

test('resolvePublishTarget keeps wiki-under token in dry mode', async () => {
  const target = await resolvePublishTarget({
    publishPathValue: 'wiki-under:wikcnToken',
    explicitFolderToken: null,
    config: {},
    fetchWikiNode: false
  });
  assert.deepEqual(target, { mode: 'wiki-under', nodeToken: 'wikcnToken' });
});

test('extractWikiNodeTokenFromUrl parses wiki link', () => {
  assert.equal(extractWikiNodeTokenFromUrl('https://foo.feishu.cn/wiki/wikcnXYZ'), 'wikcnXYZ');
  assert.equal(extractWikiNodeTokenFromUrl('https://example.com/wiki/wikcnXYZ'), '');
});

test('buildCreateDocPayload omits empty folder token', () => {
  assert.deepEqual(buildCreateDocPayload('Title', ''), { title: 'Title' });
  assert.deepEqual(buildCreateDocPayload('Title', 'fldcnToken'), { title: 'Title', folder_token: 'fldcnToken' });
});

test('extractShareUrlFromObject finds nested share URL', () => {
  const url = extractShareUrlFromObject({
    data: {
      node: {
        open_url: 'https://foo.feishu.cn/wiki/abc'
      }
    }
  });
  assert.equal(url, 'https://foo.feishu.cn/wiki/abc');
});

test('fallbackDocUrl builds docx URL', () => {
  assert.equal(fallbackDocUrl('doxcn123'), 'https://www.feishu.cn/docx/doxcn123');
});
