const {
  readImageTokenCache,
  writeImageTokenCache,
  lookupCachedImageBlock,
  rememberCachedImageBlock,
  sha256File
} = require('./image-token-cache.js');

function createImageUploadContext(docId, configBaseDir) {
  return {
    docId: String(docId || '').trim(),
    configBaseDir,
    persistentCache: readImageTokenCache(configBaseDir),
    stats: { total: 0, uploaded: 0, reused: 0 }
  };
}

function persistImageUploadContext(ctx) {
  if (!ctx?.docId) return;
  writeImageTokenCache(ctx.persistentCache, ctx.configBaseDir);
}

/**
 * 若缓存的图片块仍在占位块同一父级且紧邻占位块之后，删除占位块即可复用原块。
 * @returns {Promise<boolean>}
 */
async function tryReuseCachedImageBlock(deps, docId, parentId, placeholderId, cachedBlockId) {
  const getBlock = deps.getBlock;
  const deleteChildByIndex = deps.deleteChildByIndex;

  let cachedBlock;
  try {
    cachedBlock = await getBlock(docId, cachedBlockId);
  } catch {
    return false;
  }
  if (!cachedBlock || cachedBlock.block_type !== 27) return false;
  if (!String(cachedBlock.image?.token || '').trim()) return false;
  if (cachedBlock.parent_id !== parentId) return false;

  const parentBlock = await getBlock(docId, parentId);
  const children = parentBlock.children || [];
  const pi = children.indexOf(placeholderId);
  const bi = children.indexOf(cachedBlockId);
  if (pi < 0 || bi < 0) return false;

  // 标准布局：占位块在前，已上传图片块紧挨其后
  if (children[pi] === placeholderId && bi === pi + 1 && children[bi] === cachedBlockId) {
    await deleteChildByIndex(docId, parentId, pi);
    return true;
  }

  // 图片已在占位索引，占位块在其后
  if (children[pi] === cachedBlockId && bi === pi && children[pi + 1] === placeholderId) {
    await deleteChildByIndex(docId, parentId, pi + 1);
    return true;
  }

  // 仅图片、无占位（重复发布时占位可能尚未插入到相邻位置）
  if (children[pi] === cachedBlockId && bi === pi) {
    return true;
  }

  return false;
}

/**
 * 在占位块位置放置图片：优先复用缓存 block_id，否则新建块并上传。
 *
 * @param {object} deps
 * @param {(docId: string, blockId: string, imagePath: string, width: number, align: number, height: number) => Promise<string>} deps.uploadImageMaterialToBlock
 * @param {(docId: string, parentId: string, index: number, width: number, height: number) => Promise<string>} deps.createImageBlockAt
 * @param {(imagePath: string) => Promise<string>} [deps.sha256FileFn]
 */
async function placeImageAtPlaceholder(
  deps,
  docId,
  parentId,
  index,
  placeholderId,
  imagePath,
  width,
  height,
  uploadCtx
) {
  const hashFn = deps.sha256FileFn || sha256File;
  const sha256 = await hashFn(imagePath);
  const hasPlaceholder = Boolean(String(placeholderId || '').trim());

  if (uploadCtx) {
    uploadCtx.stats.total += 1;
    const cached = lookupCachedImageBlock(uploadCtx.persistentCache, uploadCtx.docId, sha256);
    if (cached?.blockId) {
      if (hasPlaceholder) {
        const reused = await tryReuseCachedImageBlock(deps, docId, parentId, placeholderId, cached.blockId);
        if (reused) {
          uploadCtx.stats.reused += 1;
          return { reused: true, source: 'cache-block', blockId: cached.blockId, sha256 };
        }
      } else {
        try {
          const block = await deps.getBlock(docId, cached.blockId);
          if (
            block?.block_type === 27 &&
            block.parent_id === parentId &&
            String(block.image?.token || '').trim()
          ) {
            uploadCtx.stats.reused += 1;
            return { reused: true, source: 'cache-block', blockId: cached.blockId, sha256 };
          }
        } catch (_) {
          // fall through to upload
        }
      }
    }
  }

  const imageBlockId = await deps.createImageBlockAt(docId, parentId, index, width, height);
  const fileToken = await deps.uploadImageMaterialToBlock(docId, imageBlockId, imagePath, width, 1, height);

  if (hasPlaceholder) {
    await deps.deleteChildByIndex(docId, parentId, index + 1);
  }

  if (uploadCtx) {
    uploadCtx.stats.uploaded += 1;
    uploadCtx.persistentCache = rememberCachedImageBlock(
      uploadCtx.persistentCache,
      uploadCtx.docId,
      sha256,
      { blockId: imageBlockId, fileToken, width, height }
    );
  }

  return { reused: false, source: 'upload', blockId: imageBlockId, fileToken, sha256 };
}

module.exports = {
  createImageUploadContext,
  persistImageUploadContext,
  tryReuseCachedImageBlock,
  placeImageAtPlaceholder
};
