/**
 * 按飞书文档 docId 缓存：SHA-256(图片内容) -> { blockId, fileToken?, width?, height? }
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const CACHE_FILE_NAME = 'image_token_cache.doc.json';

function resolveCacheBaseDir(configBaseDir) {
  if (configBaseDir) return configBaseDir;
  const cwdConfigPath = path.join(process.cwd(), 'publish-config.json');
  if (fs.existsSync(cwdConfigPath)) return process.cwd();
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfigHome, 'publish-to-feishu');
}

function getCacheFilePath(configBaseDir) {
  return path.join(resolveCacheBaseDir(configBaseDir), CACHE_FILE_NAME);
}

function readImageTokenCache(configBaseDir) {
  const filePath = getCacheFilePath(configBaseDir);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeImageTokenCache(cache, configBaseDir) {
  const filePath = getCacheFilePath(configBaseDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(cache, null, 2), 'utf8');
}

function getDocCacheEntry(cacheRoot, docId) {
  const docKey = String(docId || '').trim();
  if (!docKey) return {};
  const docEntry = cacheRoot[docKey];
  return docEntry && typeof docEntry === 'object' ? docEntry : {};
}

/** @returns {{ blockId: string, fileToken: string, width: number, height: number } | null} */
function lookupCachedImageBlock(cacheRoot, docId, sha256) {
  const hash = String(sha256 || '').trim().toLowerCase();
  if (!hash) return null;
  const entry = getDocCacheEntry(cacheRoot, docId)[hash];
  if (!entry || typeof entry !== 'object') return null;

  const blockId = String(entry.blockId || '').trim();
  if (blockId) {
    return {
      blockId,
      fileToken: String(entry.fileToken || '').trim(),
      width: Number(entry.width) || 0,
      height: Number(entry.height) || 0
    };
  }
  return null;
}

/** 兼容旧测试：仅 fileToken、无 blockId 时返回空字符串 */
function lookupCachedFileToken(cacheRoot, docId, sha256) {
  return lookupCachedImageBlock(cacheRoot, docId, sha256)?.fileToken || '';
}

function rememberCachedImageBlock(cacheRoot, docId, sha256, { blockId, fileToken, width, height } = {}) {
  const docKey = String(docId || '').trim();
  const hash = String(sha256 || '').trim().toLowerCase();
  const bid = String(blockId || '').trim();
  if (!docKey || !hash || !bid) return cacheRoot;

  const next = { ...cacheRoot };
  const docEntry = { ...getDocCacheEntry(next, docKey) };
  const prev = docEntry[hash] && typeof docEntry[hash] === 'object' ? docEntry[hash] : {};
  docEntry[hash] = {
    ...prev,
    blockId: bid,
    fileToken: String(fileToken || prev.fileToken || '').trim(),
    width: Number(width) || Number(prev.width) || 0,
    height: Number(height) || Number(prev.height) || 0,
    updatedAt: new Date().toISOString()
  };
  next[docKey] = docEntry;
  return next;
}

/** @deprecated 请使用 rememberCachedImageBlock */
function rememberCachedFileToken(cacheRoot, docId, sha256, fileToken) {
  return rememberCachedImageBlock(cacheRoot, docId, sha256, { blockId: '', fileToken });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * 根据待发布图片路径收集需要保留的 block_id（清空文档时跳过删除）
 */
async function collectPreserveBlockIds(docId, imagePaths, configBaseDir, sha256FileFn = sha256File) {
  const cache = readImageTokenCache(configBaseDir);
  const ids = new Set();
  for (const imagePath of imagePaths) {
    if (!imagePath || !fs.existsSync(imagePath)) continue;
    const sha256 = await sha256FileFn(imagePath);
    const entry = lookupCachedImageBlock(cache, docId, sha256);
    if (entry?.blockId) ids.add(entry.blockId);
  }
  return ids;
}

module.exports = {
  CACHE_FILE_NAME,
  getCacheFilePath,
  readImageTokenCache,
  writeImageTokenCache,
  getDocCacheEntry,
  lookupCachedImageBlock,
  lookupCachedFileToken,
  rememberCachedImageBlock,
  rememberCachedFileToken,
  collectPreserveBlockIds,
  sha256File
};
