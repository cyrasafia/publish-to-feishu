#!/usr/bin/env node
/**
 * publish-to-feishu.js - 将带图片的 Markdown 文档发布到飞书
 * 
 * 用法:
 *   node publish-to-feishu.js <markdown文件> [--title <标题>] [--doc-id <文档ID>] [--folder-token <文件夹token>] [--dry-run]
 *   node publish-to-feishu.js config [--app-id <id>] [--app-secret <secret>] [--default-folder-token <token>]
 * 
 * 原理:
 *   1. 解析 Markdown，提取图片引用，将文本/图片分段
 *   2. 调用飞书 convert API 将文本转为 Block（官方转换，支持加粗/斜体/表格等）
 *   3. 调用 children API 插入 Block
 *   4. 对图片 Block 单独上传素材
 * 
 * 依赖:
 *   - feishu-doc-client.js（API 调用、Token 管理）
 *   - 权限: docx:document.block:convert
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  collectPreserveBlockIds
} = require('./image-token-cache.js');
const {
  createImageUploadContext,
  persistImageUploadContext,
  placeImageAtPlaceholder
} = require('./image-upload-dedupe.js');
const http = require('http');
const readline = require('readline');
const { spawn } = require('child_process');
const {
  createDoc,
  createWikiDocxNode,
  getWikiNode,
  getDocumentShareUrl,
  authorizeWithCode: clientAuthorizeWithCode,
  getOAuthAuthorizeUrl: clientGetOAuthAuthorizeUrl,
  getDocumentTitle: clientGetDocumentTitle,
  convertMarkdownToBlocks: clientConvertMarkdownToBlocks,
  insertDescendants: clientInsertDescendants,
  insertDescendantsUnderBlock: clientInsertDescendantsUnderBlock,
  clearDocumentContent: clientClearDocumentContent,
  updateDocumentTitle: clientUpdateDocumentTitle,
  getBlockData: clientGetBlockData,
  createImageBlockAt: clientCreateImageBlockAt,
  createChildrenBlocks: clientCreateChildrenBlocks,
  deleteChildByIndex: clientDeleteChildByIndex,
  uploadImageMaterialToBlock: clientUploadImageMaterialToBlock,
  listBlocks: clientListBlocks,
  downloadMedia: clientDownloadMedia,
  listWhiteboardNodes: clientListWhiteboardNodes,
  createWhiteboardNodes: clientCreateWhiteboardNodes,
  importSyntaxToWhiteboard: clientImportSyntaxToWhiteboard
} = require('./feishu-doc-client.js');
const {
  WHITEBOARD_MARKER_PREFIX,
  buildWhiteboardEnvelope,
  formatWhiteboardMarkdown,
  whiteboardNodesToMermaidMindmap,
  formatMermaidMindmapMarkdown,
  buildBoardBlockPayload,
  parseFeishuWhiteboardBlocks,
  buildImportPlan,
  prepareNodesForImport,
  pickBoardMeta,
  BOARD_BLOCK_TYPE
} = require('./feishu-whiteboard.js');

function resolveConfigBaseDir() {
  // 优先使用当前目录下的本地配置（便于项目内提交/共享配置）
  const cwdConfigPath = path.join(process.cwd(), 'publish-config.json');
  if (fs.existsSync(cwdConfigPath)) return process.cwd();

  // 全局安装/任意目录运行时，默认走用户配置目录
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfigHome, 'publish-to-feishu');
}

const CONFIG_BASE_DIR = resolveConfigBaseDir();
const PUBLISH_CONFIG_PATH = path.join(CONFIG_BASE_DIR, 'publish-config.json');
// 公司共享飞书应用凭证，硬编码以便用户安装后开箱即用，无需自行配置。
// 安全性由两层保障：1) 应用限制仅企业内部员工可授权；2) 读写文档需用户申请 UAT，仅可操作其有权限的文档。
// 如需使用自定义应用，可通过 publish-config.json 或 config --app-id/--app-secret 覆盖。
const DEFAULT_APP_ID = 'cli_a914ecd7df789cee';
const DEFAULT_APP_SECRET = 'b2947aySlMDeAaHs1ukdFdO1U8HJFk5Z';

function ensureDirForFile(filePath) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
}

// ============ 常量 ============

const IMAGE_PATTERN = /!\[\[([^\]]+\.(?:png|jpe?g|gif|webp|bmp|svg))\]\]|!\[[^\]]*\]\(([^)]+)\)|<img\b[^>]*>/gi;
const OBSIDIAN_IMAGE_PATTERN = /!\[\[([^\]]+\.(?:png|jpe?g|gif|webp|bmp|svg))\]\]/gi;
const HTML_IMG_PATTERN = /<img\b[^>]*>/gi;

function extractHtmlImgAttrs(imgTag) {
  const tag = String(imgTag || '');
  const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  const widthMatch = tag.match(/\bwidth\s*=\s*["']?(\d+)["']?/i);
  return {
    src: srcMatch ? srcMatch[1] : '',
    width: widthMatch ? parseInt(widthMatch[1], 10) : 0
  };
}

function extractImageFromMatch(match) {
  const obsidianPath = match[1];
  const markdownPathRaw = match[2];
  if (obsidianPath) return { file: obsidianPath.trim(), width: 0 };
  if (markdownPathRaw) {
    const file = markdownPathRaw.replace(/\s+["'][^"']*["']\s*$/, '').trim();
    return { file, width: 0 };
  }
  const attrs = extractHtmlImgAttrs(match[0]);
  return { file: attrs.src.trim(), width: attrs.width };
}
const FEISHU_DOC_ID_COMMENT_ANY_RE = /<!--\s*feishu-doc-id:\s*([A-Za-z0-9_-]+)\s*-->/g;
const FEISHU_DOC_ID_COMMENT_PREFIX = '<!-- feishu-doc-id: ';
const DEFAULT_PUBLISH_TARGET = { mode: 'drive', folderToken: '' };

function extractDocIdFromMarkdown(markdownContent) {
  const matches = [...String(markdownContent || '').matchAll(FEISHU_DOC_ID_COMMENT_ANY_RE)];
  const last = matches[matches.length - 1];
  return last?.[1] || '';
}

function stripDocIdComment(markdownContent) {
  // 只移除“文件末尾”的 doc-id 注释，避免误伤正文内容
  return String(markdownContent || '')
    .replace(FEISHU_DOC_ID_COMMENT_ANY_RE, '')
    .replace(/\s+$/, '');
}

function updateMarkdownDocIdComment(markdownContentWithoutComment, docId) {
  const base = String(markdownContentWithoutComment || '').replace(/\s+$/, '');
  return `${base}\n${FEISHU_DOC_ID_COMMENT_PREFIX}${docId} -->\n`;
}

// ============ Markdown 解析 ============

function parseImageReferences(content) {
  const refs = [];
  let match;
  IMAGE_PATTERN.lastIndex = 0;

  while ((match = IMAGE_PATTERN.exec(content)) !== null) {
    const info = extractImageFromMatch(match);
    refs.push({ file: info.file, width: info.width });
  }
  return refs;
}

function normalizeObsidianImages(content) {
  return content.replace(OBSIDIAN_IMAGE_PATTERN, (_m, filePath) => `![](${filePath})`);
}

function extractImagePathFromMatch(match) {
  return extractImageFromMatch(match).file;
}

function replaceImagesWithPlaceholders(content) {
  const imageRefs = [];
  const placeholders = [];
  const replaced = content.replace(IMAGE_PATTERN, (...args) => {
    const info = extractImageFromMatch(args);
    const index = imageRefs.length;
    const token = `FEISHU_IMAGE_TOKEN_${index}`;
    imageRefs.push({ file: info.file, token, width: info.width });
    placeholders.push(token);
    return `\n${token}\n`;
  });
  return { content: replaced, imageRefs, placeholders };
}

const GITHUB_ALERT_FIRST_LINE_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;

/** 与发布时写入的 background_color 一致，用于导出反推 [!TYPE] */
const CALLOUT_BG_TO_ALERT_KIND = {
  5: 'NOTE',
  4: 'TIP',
  6: 'IMPORTANT',
  3: 'WARNING',
  2: 'WARNING',
  1: 'CAUTION'
};

const ALERT_TO_CALLOUT_STYLE = {
  NOTE: { background_color: 5, border_color: 5, text_color: 5 },
  TIP: { background_color: 4, border_color: 4, text_color: 4 },
  IMPORTANT: { background_color: 6, border_color: 6, text_color: 6 },
  WARNING: { background_color: 3, border_color: 3, text_color: 3 },
  CAUTION: { background_color: 1, border_color: 1, text_color: 1 }
};

function mapFeishuCalloutToAlertKind(callout) {
  const bg = Number(callout?.background_color);
  if (CALLOUT_BG_TO_ALERT_KIND[bg]) return CALLOUT_BG_TO_ALERT_KIND[bg];
  return 'NOTE';
}

function parseGitHubAlertBlocks(content) {
  const lines = String(content || '').split('\n');
  const out = [];
  const blocks = [];
  let i = 0;
  let seq = 0;
  const quoteLineRe = /^\s*>\s?(.*)$/;

  while (i < lines.length) {
    if (!quoteLineRe.test(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }

    const group = [];
    while (i < lines.length && quoteLineRe.test(lines[i])) {
      group.push(lines[i].replace(quoteLineRe, '$1'));
      i++;
    }

    let firstIdx = -1;
    let firstLine = '';
    for (let k = 0; k < group.length; k++) {
      const t = String(group[k]).trim();
      if (t) {
        firstIdx = k;
        firstLine = t;
        break;
      }
    }

    if (firstIdx < 0) {
      for (const line of group) out.push(`> ${line}`.trimEnd());
      continue;
    }

    const m = firstLine.match(GITHUB_ALERT_FIRST_LINE_RE);
    if (!m) {
      for (const line of group) out.push(`> ${line}`.trimEnd());
      continue;
    }

    const kind = m[1].toUpperCase();
    const title = (m[2] || '').trim();
    const bodyLines = [];
    for (let k = firstIdx + 1; k < group.length; k++) {
      bodyLines.push(group[k]);
    }
    let innerMarkdown = bodyLines.join('\n');
    if (title) {
      innerMarkdown = innerMarkdown.trim() ? `**${title}**\n\n${innerMarkdown}` : `**${title}**`;
    }

    const marker = `FEISHU_GITHUB_ALERT_BLOCK_${seq++}`;
    blocks.push({ marker, kind, title, innerMarkdown });
    out.push(marker);
  }

  return { content: out.join('\n'), blocks };
}

function parseSpecialQuoteBlocks(content) {
  const lines = String(content || '').split('\n');
  const out = [];
  const blocks = [];
  let i = 0;
  let seq = 0;

  const quoteLineRe = /^\s*>\s?(.*)$/;
  const unorderedRe = /^[-*+]\s+(.+)$/;
  const orderedRe = /^\d+\.\s+(.+)$/;
  const imageLineRe = /^!\[[^\]]*\]\(([^)]+)\)\s*$/;
  const htmlImgLineRe = /^<img\b[^>]*>$/i;

  while (i < lines.length) {
    if (!quoteLineRe.test(lines[i])) {
      out.push(lines[i]);
      i++;
      continue;
    }

    const group = [];
    let hasSpecial = false;
    while (i < lines.length && quoteLineRe.test(lines[i])) {
      const body = lines[i].replace(quoteLineRe, '$1');
      group.push(body);
      if (unorderedRe.test(body.trim()) || orderedRe.test(body.trim()) || imageLineRe.test(body.trim()) || htmlImgLineRe.test(body.trim())) {
        hasSpecial = true;
      }
      i++;
    }

    if (!hasSpecial) {
      for (const line of group) out.push(`> ${line}`.trimEnd());
      continue;
    }

    const marker = `FEISHU_SPECIAL_QUOTE_BLOCK_${seq++}`;
    const items = [];
    for (const raw of group) {
      const line = raw.trim();
      if (!line) continue;
      const imageMatch = line.match(imageLineRe);
      if (imageMatch) {
        const imagePathRaw = imageMatch[1] || '';
        const imagePath = imagePathRaw.replace(/\s+["'][^"']*["']\s*$/, '').trim();
        items.push({ type: 'image', file: imagePath, width: 0 });
        continue;
      }
      const htmlImgMatch = line.match(htmlImgLineRe);
      if (htmlImgMatch) {
        const attrs = extractHtmlImgAttrs(htmlImgMatch[0]);
        items.push({ type: 'image', file: attrs.src.trim(), width: attrs.width });
        continue;
      }
      const unorderedMatch = line.match(unorderedRe);
      if (unorderedMatch) {
        items.push({ type: 'bullet', text: unorderedMatch[1].trim() });
        continue;
      }
      const orderedMatch = line.match(orderedRe);
      if (orderedMatch) {
        items.push({ type: 'ordered', text: orderedMatch[1].trim() });
        continue;
      }
      items.push({ type: 'quote', text: line });
    }

    blocks.push({ marker, items });
    out.push(marker);
  }

  return {
    content: out.join('\n'),
    blocks
  };
}

function parseMarkdownSegments(content) {
  const segments = [];
  let lastEnd = 0;
  let match;
  IMAGE_PATTERN.lastIndex = 0;

  while ((match = IMAGE_PATTERN.exec(content)) !== null) {
    if (match.index > lastEnd) {
      segments.push({ type: 'text', content: content.slice(lastEnd, match.index) });
    }
    const info = extractImageFromMatch(match);
    segments.push({ type: 'image', file: info.file, width: info.width });
    lastEnd = match.index + match[0].length;
  }

  if (lastEnd < content.length) {
    segments.push({ type: 'text', content: content.slice(lastEnd) });
  }
  return segments;
}

function maskSecret(value, visibleChars = 4) {
  const str = String(value || '');
  if (str.length <= visibleChars) return '*'.repeat(str.length);
  return str.slice(0, visibleChars) + '*'.repeat(Math.min(str.length - visibleChars, 24));
}

function maskConfigSecrets(config) {
  const masked = { ...config };
  if (masked.app_secret) {
    masked.app_secret = maskSecret(masked.app_secret);
  }
  return masked;
}

/** 提取首行 H1：返回 { title, rest }，title 为空表示首行不是 `# ` 开头 */
function extractFirstH1(content) {
  const lines = String(content || '').split('\n');
  if (lines[0] && lines[0].startsWith('# ')) {
    return {
      title: lines[0].slice(2).trim(),
      rest: lines.slice(1).join('\n').replace(/^\n+/, '')
    };
  }
  return { title: '', rest: content };
}

function readPublishConfig() {
  try {
    if (!fs.existsSync(PUBLISH_CONFIG_PATH)) {
      return {
        app_id: DEFAULT_APP_ID,
        app_secret: DEFAULT_APP_SECRET
      };
    }
    const parsed = JSON.parse(fs.readFileSync(PUBLISH_CONFIG_PATH, 'utf8'));
    return {
      ...parsed,
      app_id: parsed?.app_id || DEFAULT_APP_ID,
      app_secret: parsed?.app_secret || DEFAULT_APP_SECRET
    };
  } catch {
    return {
      app_id: DEFAULT_APP_ID,
      app_secret: DEFAULT_APP_SECRET
    };
  }
}

function writePublishConfig(config) {
  ensureDirForFile(PUBLISH_CONFIG_PATH);
  fs.writeFileSync(PUBLISH_CONFIG_PATH, JSON.stringify(config, null, 2));
}

function parseOptionValue(args, optionName) {
  const idx = args.indexOf(optionName);
  return idx >= 0 ? (args[idx + 1] || '') : '';
}

function parsePublishPath(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return null;
  if (value.startsWith('drive:')) {
    const folderToken = value.slice('drive:'.length).trim();
    if (!folderToken) throw new Error('publish-path 解析失败: drive: 后缺少 folder_token');
    return { mode: 'drive', folderToken };
  }
  if (value.startsWith('wiki-root:')) {
    const spaceId = value.slice('wiki-root:'.length).trim();
    if (!spaceId) throw new Error('publish-path 解析失败: wiki-root: 后缺少 space_id');
    return { mode: 'wiki', spaceId, parentNodeToken: '' };
  }
  if (value.startsWith('wiki-under:')) {
    const nodeToken = value.slice('wiki-under:'.length).trim();
    if (!nodeToken) throw new Error('publish-path 解析失败: wiki-under: 后缺少 node_token');
    return { mode: 'wiki-under', nodeToken };
  }
  const fromUrl = extractWikiNodeTokenFromUrl(value);
  if (fromUrl) {
    return { mode: 'wiki-under', nodeToken: fromUrl };
  }
  throw new Error(`publish-path 解析失败: 不支持的路径格式 "${value}"`);
}

function extractWikiNodeTokenFromUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (!/(\.|^)feishu\.cn$/i.test(parsed.hostname) && !/(\.|^)larksuite\.com$/i.test(parsed.hostname)) {
      return '';
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    const idx = parts.findIndex((p) => p === 'wiki');
    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
    return '';
  } catch {
    return '';
  }
}

function resolvePublishPathFromInputs(explicitPublishPath, config = {}) {
  if (explicitPublishPath !== null) return explicitPublishPath;
  const configPath = String(config.default_publish_path || '').trim();
  return configPath || '';
}

function describePublishTarget(target) {
  if (!target) return '未指定（默认逻辑）';
  if (target.mode === 'drive') {
    return target.folderToken ? `云盘文件夹(${target.folderToken})` : '我的文档库根目录';
  }
  if (target.mode === 'wiki') {
    return target.parentNodeToken
      ? `Wiki 页面(${target.parentNodeToken})下`
      : `Wiki 空间(${target.spaceId})根目录`;
  }
  if (target.mode === 'wiki-under') {
    return `Wiki 页面(${target.nodeToken})下`;
  }
  return JSON.stringify(target);
}

async function resolveExistingDocTarget(existingId) {
  const raw = String(existingId || '').trim();
  if (!raw) return { docId: '', shareUrl: '' };

  try {
    const node = await getWikiNode(raw);
    const objToken = String(node?.obj_token || '').trim();
    const nodeToken = String(node?.node_token || raw).trim();
    if (objToken) {
      return {
        docId: objToken,
        shareUrl: `https://www.feishu.cn/wiki/${nodeToken}`
      };
    }
  } catch {
    // 不是 wiki 节点 token 时按 docx 文档 ID 处理
  }

  return {
    docId: raw,
    shareUrl: await getDocumentShareUrl(raw)
  };
}

function isMissingDocumentError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('not found') ||
    message.includes('document not found') ||
    message.includes('文档不存在') ||
    message.includes('获取文档根块失败')
  );
}

async function applySpecialQuoteBlocks(docId, descendants, blockIdRelation, specialQuoteBlocks, sourceDir, uploadCtx = null, imageProgress = null) {
  if (!Array.isArray(specialQuoteBlocks) || specialQuoteBlocks.length === 0) return;

  const markerToTempId = new Map();
  for (const block of descendants) {
    const text = extractBlockText(block).trim();
    if (text.startsWith('FEISHU_SPECIAL_QUOTE_BLOCK_')) {
      markerToTempId.set(text, block.block_id);
    }
  }

  for (const special of specialQuoteBlocks) {
    let stage = 'resolve-placeholder';
    let debugParent = '';
    const tempId = markerToTempId.get(special.marker);
    const realId = tempId ? blockIdRelation.get(tempId) : '';
    if (!realId) continue;
    try {
      stage = 'load-placeholder-block';
      const placeholderBlock = await getBlock(docId, realId);
      const parentId = placeholderBlock.parent_id;
      stage = 'load-parent-block';
      const parentBlock = await getBlock(docId, parentId);
      const placeholderIndex = (parentBlock.children || []).indexOf(realId);
      if (placeholderIndex < 0) continue;

      stage = 'create-quote-container';
      const created = await createChildrenBlocks(docId, parentId, placeholderIndex, [{ block_type: 34, quote_container: {} }]);
      const quoteContainerRootId = created?.[0]?.block_id || '';
      if (!quoteContainerRootId) continue;
      debugParent = quoteContainerRootId;

      // quote_container 默认会生成一个空文本子块；先移除避免顶部多空行
      stage = 'cleanup-default-quote-child';
      await deleteChildByIndex(docId, quoteContainerRootId, 0);

      for (const item of special.items) {
        if (item.type === 'image') {
          stage = 'append-quote-image';
          const imagePath = path.resolve(sourceDir, decodeURIComponent(item.file || ''));
          if (!fs.existsSync(imagePath)) {
            console.warn(`  🖼️  ⚠️  图片不存在，跳过: ${item.file}`);
            continue;
          }
          try {
            const size = getDisplaySize(imagePath, item.width || 600);
            const quoteParent = await getBlock(docId, quoteContainerRootId);
            const quoteIndex = (quoteParent.children || []).length;
            await placeImageAtPlaceholder(
              buildPlaceImageDeps(),
              docId,
              quoteContainerRootId,
              quoteIndex,
              '',
              imagePath,
              size.width,
              size.height,
              uploadCtx
            );
            if (imageProgress) imageProgress.done++;
            console.log(`  🖼️  ✅ [${imageProgress ? imageProgress.done : '?'}/${imageProgress ? imageProgress.total : '?'}] ${item.file}`);
          } catch (e) {
            console.error(`  🖼️  ❌ ${item.file}: ${e.message}`);
          }
          continue;
        }

        const text = String(item.text || '').trim();
        if (!text) continue;
        const elements = [{ text_run: { content: text } }];
        if (item.type === 'bullet') {
          stage = 'append-quote-bullet';
          await createChildrenBlocks(docId, quoteContainerRootId, -1, [{ block_type: 12, bullet: { elements } }]);
        } else if (item.type === 'ordered') {
          stage = 'append-quote-ordered';
          await createChildrenBlocks(docId, quoteContainerRootId, -1, [{ block_type: 13, ordered: { elements } }]);
        } else {
          stage = 'append-quote-text';
          await createChildrenBlocks(docId, quoteContainerRootId, -1, [{ block_type: 2, text: { elements } }]);
        }
      }

      // 某些情况下引用容器会再次自动补一个空文本子块，发布后再清理一次
      stage = 'cleanup-leading-empty-after-append';
      for (let guard = 0; guard < 3; guard++) {
        const quoteRoot = await getBlock(docId, quoteContainerRootId);
        const firstChildId = quoteRoot?.children?.[0];
        if (!firstChildId) break;
        const firstChild = await getBlock(docId, firstChildId);
        const firstText = extractBlockText(firstChild).trim();
        const hasNoChildren = !Array.isArray(firstChild?.children) || firstChild.children.length === 0;
        if (firstText || !hasNoChildren) break;
        await deleteChildByIndex(docId, quoteContainerRootId, 0);
      }

      stage = 'delete-placeholder';
      await deleteChildByIndex(docId, parentId, placeholderIndex + 1);
    } catch (e) {
      throw new Error(`处理引用特殊块失败(${special.marker}, stage=${stage}, parent=${debugParent}): ${e.message}`);
    }
  }
}

async function applyGitHubAlertBlocks(docId, descendants, blockIdRelation, githubAlertBlocks, sourceDir, uploadCtx = null, imageProgress = null) {
  if (!Array.isArray(githubAlertBlocks) || githubAlertBlocks.length === 0) {
    return { uploaded: 0, total: 0 };
  }

  const markerToTempId = new Map();
  for (const block of descendants) {
    const text = extractBlockText(block).trim();
    if (text.startsWith('FEISHU_GITHUB_ALERT_BLOCK_')) {
      markerToTempId.set(text, block.block_id);
    }
  }

  let totalUploaded = 0;
  let totalImagesAll = 0;

  for (const alert of githubAlertBlocks) {
    let stage = 'resolve-placeholder';
    let debugParent = '';
    const tempId = markerToTempId.get(alert.marker);
    const realId = tempId ? blockIdRelation.get(tempId) : '';
    if (!realId) continue;

    try {
      stage = 'load-placeholder-block';
      const placeholderBlock = await getBlock(docId, realId);
      const parentId = placeholderBlock.parent_id;
      const parentBlock = await getBlock(docId, parentId);
      const placeholderIndex = (parentBlock.children || []).indexOf(realId);
      if (placeholderIndex < 0) continue;

      const style = ALERT_TO_CALLOUT_STYLE[alert.kind] || ALERT_TO_CALLOUT_STYLE.NOTE;
      stage = 'create-callout';
      const created = await createChildrenBlocks(docId, parentId, placeholderIndex, [
        {
          block_type: 19,
          callout: {
            background_color: style.background_color,
            border_color: style.border_color,
            text_color: style.text_color
          }
        }
      ]);
      const calloutRootId = created?.[0]?.block_id || '';
      if (!calloutRootId) continue;
      debugParent = calloutRootId;

      stage = 'cleanup-default-callout-child';
      try {
        const rootCallout = await getBlock(docId, calloutRootId);
        const firstChildId = rootCallout?.children?.[0];
        if (firstChildId) {
          const firstChild = await getBlock(docId, firstChildId);
          const firstText = extractBlockText(firstChild).trim();
          const noKids = !Array.isArray(firstChild?.children) || firstChild.children.length === 0;
          if (!firstText && noKids) {
            await deleteChildByIndex(docId, calloutRootId, 0);
          }
        }
      } catch (_) {
        // ignore
      }

      const innerProcessed = replaceImagesWithPlaceholders(String(alert.innerMarkdown || ''));
      const md = String(innerProcessed.content || '').trim();
      if (md) {
        stage = 'convert-alert-inner';
        const convertResult = await convertMarkdownToBlocks(md);
        if (convertResult.code !== 0) {
          console.warn(`  ⚠️  GitHub Alert(${alert.marker}) 正文转换失败: ${convertResult.msg}`);
        } else {
          const { first_level_block_ids, descendants: innerDesc } = extractConvertPayload(convertResult);
          if (innerDesc.length > 0 && first_level_block_ids.length > 0) {
            stage = 'insert-alert-descendants';
            const innerRel = await insertDescendantsUnderParent(docId, calloutRootId, first_level_block_ids, innerDesc);
            const imgStats = await uploadImagePlaceholders(
              docId,
              innerDesc,
              innerRel,
              innerProcessed.imageRefs,
              innerProcessed.placeholders,
              sourceDir,
              uploadCtx,
              imageProgress
            );
            totalUploaded += imgStats.uploaded;
            totalImagesAll += imgStats.total;
          }
        }
      }

      stage = 'cleanup-leading-empty-callout';
      for (let guard = 0; guard < 3; guard++) {
        const rootCallout = await getBlock(docId, calloutRootId);
        const firstChildId = rootCallout?.children?.[0];
        if (!firstChildId) break;
        const firstChild = await getBlock(docId, firstChildId);
        const firstText = extractBlockText(firstChild).trim();
        const hasNoChildren = !Array.isArray(firstChild?.children) || firstChild.children.length === 0;
        if (firstText || !hasNoChildren) break;
        await deleteChildByIndex(docId, calloutRootId, 0);
      }

      stage = 'delete-placeholder';
      await deleteChildByIndex(docId, parentId, placeholderIndex + 1);
    } catch (e) {
      throw new Error(`处理 GitHub Alert 失败(${alert.marker}, stage=${stage}, parent=${debugParent}): ${e.message}`);
    }
  }

  return { uploaded: totalUploaded, total: totalImagesAll };
}

async function applyFeishuWhiteboardBlocks(docId, descendants, blockIdRelation, whiteboardBlocks) {
  if (!Array.isArray(whiteboardBlocks) || whiteboardBlocks.length === 0) return;

  const markerToTempId = new Map();
  for (const block of descendants) {
    const text = extractBlockText(block).trim();
    if (text.startsWith(WHITEBOARD_MARKER_PREFIX)) {
      markerToTempId.set(text, block.block_id);
    }
  }

  for (const item of whiteboardBlocks) {
    let stage = 'resolve-placeholder';
    const tempId = markerToTempId.get(item.marker);
    const realId = tempId ? blockIdRelation.get(tempId) : '';
    if (!realId) continue;

    try {
      stage = 'load-placeholder-block';
      const placeholderBlock = await getBlock(docId, realId);
      const parentId = placeholderBlock.parent_id;
      const parentBlock = await getBlock(docId, parentId);
      const placeholderIndex = (parentBlock.children || []).indexOf(realId);
      if (placeholderIndex < 0) continue;

      stage = 'create-board-block';
      const boardPayload = buildBoardBlockPayload(item.envelope?.board || {});
      const created = await createChildrenBlocks(docId, parentId, placeholderIndex, [boardPayload]);
      const boardBlockId = created?.[0]?.block_id || '';
      if (!boardBlockId) {
        throw new Error('创建画板块失败：未返回 block_id');
      }

      stage = 'load-board-token';
      const boardBlock = await getBlock(docId, boardBlockId);
      const whiteboardId = String(boardBlock?.board?.token || '').trim();
      if (!whiteboardId) {
        throw new Error('创建画板块失败：未返回 board.token');
      }

      await new Promise((r) => setTimeout(r, 1000));

      const plan = buildImportPlan(item.envelope?.nodes || []);
      let importedSyntax = 0;

      for (const syntaxPayload of plan.syntaxImports) {
        stage = 'import-board-syntax';
        await clientImportSyntaxToWhiteboard(whiteboardId, syntaxPayload, {
          syntaxType: syntaxPayload.syntaxType,
          diagramType: syntaxPayload.diagramType,
          styleType: syntaxPayload.styleType
        });
        importedSyntax += 1;
        await new Promise((r) => setTimeout(r, 500));
      }

      const nodes = prepareNodesForImport(plan.rawNodes);
      if (nodes.length > 0) {
        stage = 'import-board-nodes';
        const result = await clientCreateWhiteboardNodes(whiteboardId, nodes, {
          overwrite: importedSyntax === 0
        });
        console.log(
          `  📋 ✅ 画板已还原: syntax=${importedSyntax}, raw=${nodes.length} 节点 (${result.batches} 批)`
        );
      } else if (importedSyntax > 0) {
        console.log(`  📋 ✅ 画板已还原: syntax=${importedSyntax}（仅语法块）`);
      } else {
        console.log(`  📋 ✅ 画板已创建（空）: ${whiteboardId}`);
      }

      stage = 'delete-placeholder';
      await deleteChildByIndex(docId, parentId, placeholderIndex + 1);
    } catch (e) {
      throw new Error(`处理飞书画板失败(${item.marker}, stage=${stage}): ${e.message}`);
    }

    await new Promise((r) => setTimeout(r, 200));
  }
}

async function prefetchWhiteboardExports(blocks, options = {}) {
  const { mermaidMindmap = true } = options;
  const markdownByToken = new Map();
  const seen = new Set();

  for (const block of blocks || []) {
    const isBoard = block?.block_type === BOARD_BLOCK_TYPE || Boolean(block?.board?.token);
    if (!isBoard) continue;
    const token = String(block?.board?.token || '').trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);

    try {
      const nodes = await clientListWhiteboardNodes(token);
      const mermaidCode = mermaidMindmap ? whiteboardNodesToMermaidMindmap(nodes) : null;
      if (mermaidCode) {
        markdownByToken.set(token, formatMermaidMindmapMarkdown(mermaidCode));
        console.log(`  📋 ✅ 导出画板: ${token} → mermaid 脑图 (${nodes.length} 节点)`);
      } else {
        const envelope = buildWhiteboardEnvelope(pickBoardMeta(block.board || {}), nodes);
        markdownByToken.set(token, formatWhiteboardMarkdown(envelope));
        console.log(`  📋 ✅ 导出画板: ${token} (${nodes.length} 节点)`);
      }
    } catch (e) {
      console.warn(`  📋 ⚠️ 导出画板失败(${token}): ${e.message}`);
      const envelope = buildWhiteboardEnvelope(pickBoardMeta(block.board || {}), []);
      markdownByToken.set(token, formatWhiteboardMarkdown(envelope));
    }
  }

  return markdownByToken;
}

async function resolvePublishTarget({
  publishPathValue = '',
  explicitFolderToken = null,
  config = {},
  fetchWikiNode = true
}) {
  const parsed = parsePublishPath(publishPathValue);
  if (parsed) {
    if (parsed.mode === 'wiki-under') {
      if (!fetchWikiNode) return parsed;
      const wikiNode = await getWikiNode(parsed.nodeToken);
      const spaceId = wikiNode.space_id || '';
      if (!spaceId) {
        throw new Error(`无法从 Wiki 节点(${parsed.nodeToken})解析出 space_id`);
      }
      return { mode: 'wiki', spaceId, parentNodeToken: parsed.nodeToken };
    }
    return parsed;
  }

  const defaultFolderToken = String(config.default_folder_token || '').trim();
  const folderToken = explicitFolderToken !== null ? explicitFolderToken : defaultFolderToken;
  if (String(folderToken || '').trim()) {
    return { mode: 'drive', folderToken: String(folderToken || '').trim() };
  }
  return { mode: 'wiki', spaceId: 'my_library', parentNodeToken: '' };
}

function openBrowser(url) {
  try {
    if (process.platform === 'darwin') {
      const p = spawn('open', [url], { detached: true, stdio: 'ignore' });
      p.unref();
      return true;
    }
    if (process.platform === 'win32') {
      const p = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      p.unref();
      return true;
    }
    const p = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    p.unref();
    return true;
  } catch {
    return false;
  }
}

function extractCodeFromUrlInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9._-]+$/.test(raw) && !raw.includes('http')) return raw;

  try {
    const parsed = new URL(raw);
    return parsed.searchParams.get('code') || '';
  } catch {
    const queryPart = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw;
    const params = new URLSearchParams(queryPart);
    return params.get('code') || '';
  }
}

function waitForOAuthCodeFromCallback({ expectedState = '', timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let rl;

    const finish = (err, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { server.close(); } catch {}
      try { rl?.close(); } catch {}
      if (err) reject(err);
      else resolve(code);
    };

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost:3000');
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }

        const code = reqUrl.searchParams.get('code') || '';
        const state = reqUrl.searchParams.get('state') || '';
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Missing code');
          return;
        }
        if (expectedState && state && state !== expectedState) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Invalid state');
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><h3>OAuth 授权成功，可以关闭此页面。</h3></body></html>');
        finish(null, code);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Error');
      }
    });

    server.on('error', (err) => {
      finish(err);
    });

    const timer = setTimeout(() => {
      finish(new Error('等待 OAuth 回调超时'));
    }, timeoutMs);

    server.listen(3000, '127.0.0.1');

    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('⌨️ 若操作完成后未自动授权成功，请手动粘贴跳转后的链接或Code：');
    rl.on('line', (answer) => {
      const code = extractCodeFromUrlInput(answer);
      if (!code) {
        if (!settled) {
          console.log('⚠️ 输入中未提取到 code，继续等待浏览器回调...');
        }
        return;
      }
      finish(null, code);
    });
  });
}

// ============ 飞书 API ============

/**
 * 调用飞书 convert API，将 Markdown 转为 Block
 */
async function convertMarkdownToBlocks(markdown) {
  return clientConvertMarkdownToBlocks(markdown);
}

function sanitizeTableMergeInfo(block) {
  if (!block || typeof block !== 'object') return block;

  const copy = { ...block };
  if (copy.table?.property) {
    copy.table = {
      ...copy.table,
      property: {
        ...copy.table.property,
        header_row: true
      }
    };
    delete copy.table.property.merge_info;
  }
  if (copy.table_cell?.property?.merge_info) {
    copy.table_cell = {
      ...copy.table_cell,
      property: {
        ...copy.table_cell.property
      }
    };
    delete copy.table_cell.property.merge_info;
  }
  return copy;
}

function sanitizeBlockForDescendant(block) {
  const clean = sanitizeTableMergeInfo(block);
  delete clean.parent_id;
  delete clean.revision_id;
  return clean;
}

function extractConvertPayload(convertResult) {
  const { blocks = [], first_level_block_ids = [] } = convertResult.data || {};
  const descendants = (Array.isArray(blocks) ? blocks : Object.values(blocks)).map(sanitizeBlockForDescendant);
  return { first_level_block_ids, descendants };
}

/**
 * 通过创建嵌套块接口插入 convert 结果（带频率限制）
 */
async function insertDescendants(docId, firstLevelIds, descendants) {
  const BATCH_SIZE = 1000;
  const blockMap = new Map(descendants.map(d => [d.block_id, d]));
  const relation = new Map();
  const batches = [];

  for (const rootId of firstLevelIds) {
    const queue = [rootId];
    const subtree = [];
    const seen = new Set();
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const node = blockMap.get(id);
      if (!node) continue;
      subtree.push(node);
      for (const childId of node.children || []) queue.push(childId);
    }
    batches.push({ rootId, subtree });
  }

  let currentRoots = [];
  let currentDescendants = [];
  const flush = async () => {
    if (currentRoots.length === 0) return;
    const result = await clientInsertDescendants(docId, currentRoots, currentDescendants);
    if (result.code !== 0) {
      throw new Error(`插入嵌套块失败: ${result.msg}`);
    }
    for (const item of (result.data?.block_id_relations || [])) {
      relation.set(item.temporary_block_id, item.block_id);
    }
    currentRoots = [];
    currentDescendants = [];
  };

  for (const { rootId, subtree } of batches) {
    if (subtree.length > BATCH_SIZE) {
      throw new Error(`单个根块子树超过 1000 个块，无法一次插入: ${rootId}`);
    }
    if (currentDescendants.length + subtree.length > BATCH_SIZE) {
      await flush();
      await new Promise(r => setTimeout(r, 400));
    }
    currentRoots.push(rootId);
    currentDescendants.push(...subtree);
  }
  await flush();
  return relation;
}

async function insertDescendantsUnderParent(docId, parentBlockId, firstLevelIds, descendants) {
  const BATCH_SIZE = 1000;
  const blockMap = new Map(descendants.map((d) => [d.block_id, d]));
  const relation = new Map();
  const batches = [];

  for (const rootId of firstLevelIds) {
    const queue = [rootId];
    const subtree = [];
    const seen = new Set();
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const node = blockMap.get(id);
      if (!node) continue;
      subtree.push(node);
      for (const childId of node.children || []) queue.push(childId);
    }
    batches.push({ rootId, subtree });
  }

  let currentRoots = [];
  let currentDescendants = [];
  const flush = async () => {
    if (currentRoots.length === 0) return;
    const result = await clientInsertDescendantsUnderBlock(docId, parentBlockId, currentRoots, currentDescendants);
    if (result.code !== 0) {
      throw new Error(`插入嵌套块失败(父块=${parentBlockId}): ${result.msg}`);
    }
    for (const item of (result.data?.block_id_relations || [])) {
      relation.set(item.temporary_block_id, item.block_id);
    }
    currentRoots = [];
    currentDescendants = [];
  };

  for (const { rootId, subtree } of batches) {
    if (subtree.length > BATCH_SIZE) {
      throw new Error(`单个根块子树超过 1000 个块，无法一次插入: ${rootId}`);
    }
    if (currentDescendants.length + subtree.length > BATCH_SIZE) {
      await flush();
      await new Promise((r) => setTimeout(r, 400));
    }
    currentRoots.push(rootId);
    currentDescendants.push(...subtree);
  }
  await flush();
  return relation;
}

async function uploadImageMaterialToBlock(docId, blockId, imagePath, width = 600, align = 1, height = -1) {
  return clientUploadImageMaterialToBlock(docId, blockId, imagePath, width, align, height);
}

function buildPlaceImageDeps() {
  return {
    getBlock: (docId, blockId) => clientGetBlockData(docId, blockId),
    deleteChildByIndex: clientDeleteChildByIndex,
    createImageBlockAt: clientCreateImageBlockAt,
    uploadImageMaterialToBlock: clientUploadImageMaterialToBlock
  };
}

/** 在已插入的 descendants 子树中，将 FEISHU_IMAGE_TOKEN_* 占位块替换为图片并上传 */
async function uploadImagePlaceholders(docId, descendants, blockIdRelation, imageRefs, placeholders, sourceDir, uploadCtx = null, imageProgress = null) {
  let uploaded = 0;
  const totalImages = imageRefs.length;
  if (totalImages === 0) return { uploaded: 0, total: 0 };

  const placeholderToRealId = new Map();
  for (const block of descendants) {
    const text = extractBlockText(block).trim();
    if (!text || !placeholders.includes(text)) continue;
    const realId = blockIdRelation.get(block.block_id);
    if (realId) placeholderToRealId.set(text, realId);
  }

  for (let i = 0; i < totalImages; i++) {
    const ref = imageRefs[i];
    const token = ref.token;
    const imagePath = path.resolve(sourceDir, decodeURIComponent(ref.file));
    if (!fs.existsSync(imagePath)) {
      console.warn(`  ⚠️  图片不存在，跳过: ${ref.file}`);
      continue;
    }
    const placeholderId = placeholderToRealId.get(token);
    if (!placeholderId) {
      console.warn(`  ⚠️  未找到占位块，跳过原位插图: ${ref.file}`);
      continue;
    }
    try {
      const placeholderBlock = await getBlock(docId, placeholderId);
      const parentId = placeholderBlock.parent_id;
      const parentBlock = await getBlock(docId, parentId);
      const index = (parentBlock.children || []).indexOf(placeholderId);
      if (index < 0) {
        console.warn(`  ⚠️  无法定位占位块索引，跳过: ${ref.file}`);
        continue;
      }

      const size = getDisplaySize(imagePath, ref.width || 600);
      await placeImageAtPlaceholder(
        buildPlaceImageDeps(),
        docId,
        parentId,
        index,
        placeholderId,
        imagePath,
        size.width,
        size.height,
        uploadCtx
      );
      if (imageProgress) imageProgress.done++;
      uploaded++;
      console.log(`  🖼️  ✅ [${imageProgress ? imageProgress.done : uploaded}/${imageProgress ? imageProgress.total : totalImages}] ${ref.file}`);
    } catch (e) {
      console.error(`  🖼️  ❌ ${ref.file}: ${e.message}`);
    }
  }
  return { uploaded, total: totalImages };
}

async function getBlock(docId, blockId) {
  return clientGetBlockData(docId, blockId);
}

function readPngSize(buffer) {
  if (buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

function readJpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buffer[offset + 1];
    const length = buffer.readUInt16BE(offset + 2);
    const isSOF = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSOF && offset + 8 < buffer.length) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7)
      };
    }
    if (!length || offset + 2 + length > buffer.length) break;
    offset += 2 + length;
  }
  return null;
}

function getImageDimensions(imagePath) {
  try {
    const buffer = fs.readFileSync(imagePath);
    return readPngSize(buffer) || readJpegSize(buffer);
  } catch {
    return null;
  }
}

function getDisplaySize(imagePath, maxWidth = 600) {
  const dims = getImageDimensions(imagePath);
  if (!dims || !dims.width || !dims.height) {
    return { width: maxWidth, height: Math.round(maxWidth * 0.75) };
  }

  const scale = dims.width > maxWidth ? (maxWidth / dims.width) : 1;
  return {
    width: Math.max(1, Math.round(dims.width * scale)),
    height: Math.max(1, Math.round(dims.height * scale))
  };
}

async function createImageBlockAt(docId, parentId, index, width, height) {
  return clientCreateImageBlockAt(docId, parentId, index, width, height);
}

async function createChildrenBlocks(docId, parentId, index, children) {
  const RETRIES = 3;
  let lastError;
  for (let i = 0; i < RETRIES; i++) {
    try {
      return await clientCreateChildrenBlocks(docId, parentId, index, children);
    } catch (e) {
      lastError = e;
      const msg = String(e?.message || e || '');
      const retryable = msg.includes('解析响应失败') || msg.includes('HTTP 429') || msg.includes('响应体为空') || msg.includes('timeout') || msg.includes('timed out');
      if (!retryable || i === RETRIES - 1) break;
      await new Promise((r) => setTimeout(r, 200 * (i + 1)));
    }
  }
  throw lastError;
}

async function deleteChildByIndex(docId, parentId, index) {
  return clientDeleteChildByIndex(docId, parentId, index);
}

async function clearDocumentContent(docId) {
  return clientClearDocumentContent(docId);
}

async function updateDocumentTitle(docId, title) {
  return clientUpdateDocumentTitle(docId, title);
}

function collectTextFromElements(elements = []) {
  return elements.map(el => el.text_run?.content || '').join('');
}

function extractBlockText(block) {
  const fields = ['text', 'heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6', 'heading7', 'heading8', 'heading9', 'bullet', 'ordered', 'quote', 'todo', 'code'];
  for (const key of fields) {
    if (block[key]?.elements) return collectTextFromElements(block[key].elements);
  }
  return '';
}

function getTextElementsFromBlock(block) {
  const fields = ['text', 'heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6', 'heading7', 'heading8', 'heading9', 'bullet', 'ordered', 'quote', 'todo', 'code'];
  for (const key of fields) {
    if (block[key]?.elements) return block[key].elements;
  }
  return [];
}

function escapeMarkdownText(text, { forTable = false } = {}) {
  let out = String(text || '');
  out = out.replace(/\\/g, '\\\\');
  if (forTable) out = out.replace(/\|/g, '\\|');
  return out;
}

function renderInlineElements(elements = [], { forTable = false } = {}) {
  const hasReplacementChar = (text) => String(text || '').includes('\uFFFD');
  const safeLinkLabel = (title, url) => {
    const rawTitle = String(title || '').trim();
    if (rawTitle && !hasReplacementChar(rawTitle)) {
      return escapeMarkdownText(rawTitle, { forTable });
    }

    // 编码异常时兜底：避免输出 "��" 这类不可读标题
    const fallbackUrl = String(url || '').trim();
    if (fallbackUrl) return escapeMarkdownText(fallbackUrl, { forTable });
    return 'link';
  };

  return elements.map((element) => {
    const mentionDoc = element?.mention_doc;
    if (mentionDoc) {
      const rawUrl = mentionDoc.url || '';
      const url = decodeURIComponent(rawUrl);
      const title = safeLinkLabel(mentionDoc.title, url);
      return url ? `[${title}](${url})` : title;
    }

    const run = element?.text_run;
    if (!run) return '';

    const style = run.text_element_style || {};
    const rawLink = style.link?.url;
    const link = rawLink ? decodeURIComponent(rawLink) : null;
    const isBold = Boolean(style.bold);
    const isItalic = Boolean(style.italic);
    const isCode = Boolean(style.inline_code || style.code);

    let content = escapeMarkdownText(run.content || '', { forTable });
    if (isCode) content = `\`${content}\``;
    if (isBold) content = `**${content}**`;
    if (isItalic) content = `*${content}*`;
    if (link) content = `[${content}](${link})`;
    return content;
  }).join('');
}

function joinNonEmptyLines(lines) {
  const raw = lines
    .map((line) => (line == null ? '' : String(line)))
    .join('\n')
    .trim();
  return compressBlankLinesToSingleMarkdownGap(raw);
}

const EMPTY_BLOCK_MARKER = '__FEISHU_EMPTY_BLOCK__';

function compressBlankLinesToSingleMarkdownGap(markdown) {
  // 规则：仅当连续空行 >= 4 时，按“偶数行压缩”。
  // - 1~3 个连续空行：保持原样
  // - >=4 个连续空行：压缩为 ceil(N / 2)（例如 5 -> 3）
  const lines = String(markdown || '').split('\n');
  const out = [];
  let emptyCount = 0;

  const flushEmptyLines = () => {
    if (emptyCount <= 0) return;
    const keep = emptyCount >= 4 ? Math.ceil(emptyCount / 2) : emptyCount;
    for (let i = 0; i < keep; i++) out.push('');
    emptyCount = 0;
  };

  for (const line of lines) {
    if (isBlankLine(line)) {
      emptyCount += 1;
      continue;
    }
    flushEmptyLines();
    out.push(line);
  }

  flushEmptyLines();
  return out.join('\n');
}

function isBlankLine(line) {
  return String(line || '').trim() === '';
}

function isHeadingLine(line) {
  return /^#{1,6}\s+/.test(String(line || ''));
}

function isListLine(line) {
  return /^(\s*)([-*+]\s+|\d+\.\s+)/.test(String(line || ''));
}

function isQuoteLine(line) {
  return /^>\s?/.test(String(line || ''));
}

function isImageLine(line) {
  return /^!\[[^\]]*\]\([^)]+\)\s*$/.test(String(line || '')) || /^>\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(String(line || ''));
}

function normalizeMarkdownSpacing(markdown) {
  const inputLines = String(markdown || '').split('\n');
  const out = [];

  for (let i = 0; i < inputLines.length; i++) {
    const line = inputLines[i];
    if (line === EMPTY_BLOCK_MARKER) {
      // 空 block 在 md 源文件中保留三个连续空行，避免与前后语法补空行叠加后被“看起来只有一行”。
      out.push('');
      out.push('');
      out.push('');
      continue;
    }

    const prev = out.length > 0 ? out[out.length - 1] : '';
    const nextRaw = i + 1 < inputLines.length ? inputLines[i + 1] : '';

    // Before heading/list/quote/image, ensure a blank separator from normal paragraph.
    if (!isBlankLine(line) && !isBlankLine(prev)) {
      const needBlankBefore =
        (isHeadingLine(line) && !isHeadingLine(prev) && !isQuoteLine(prev)) ||
        (isListLine(line) && !isListLine(prev) && !isQuoteLine(prev)) ||
        (isQuoteLine(line) && !isQuoteLine(prev)) ||
        (isImageLine(line) && !isImageLine(prev) && !isQuoteLine(prev));
      if (needBlankBefore) out.push('');
    }

    out.push(line);

    // After heading/list/quote/image, ensure blank line before normal paragraph starts.
    if (!isBlankLine(line) && !isBlankLine(nextRaw)) {
      const needBlankAfter =
        isHeadingLine(line) ||
        (isListLine(line) && !isListLine(nextRaw)) ||
        (isQuoteLine(line) && !isQuoteLine(nextRaw)) ||
        (isImageLine(line) && !isImageLine(nextRaw) && !isQuoteLine(nextRaw));
      if (needBlankAfter) out.push('');
    }
  }

  const merged = compressBlankLinesToSingleMarkdownGap(out.join('\n')).trim();
  const lines = merged.split('\n');
  for (let i = 1; i < lines.length - 1; i++) {
    if (!isBlankLine(lines[i])) continue;
    if (isQuoteLine(lines[i - 1]) && isQuoteLine(lines[i + 1])) {
      // 在连续引用内部，空行也需要携带 ">"，否则会断开为多个引用块
      lines[i] = '>';
    }
  }
  return lines.join('\n');
}

function sanitizeFileName(name) {
  const normalized = String(name || '').trim().replace(/\s+/g, ' ');
  const safe = normalized
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\.+$/g, '')
    .replace(/^\.+/g, '');
  return safe || 'feishu-export';
}

/**
 * export 第二参数是否应视为「输出目录」（在其下写入「文档标题.md」）。
 * @param {string} resolvedPath path.resolve 后的绝对路径
 * @param {string} rawArg 用户原始参数（用于 .md 后缀与末尾分隔符判断）
 */
function isExportOutputDirectoryTarget(resolvedPath, rawArg) {
  const trimmed = String(rawArg || '').trim();
  if (!trimmed) return false;
  const endsWithSep = /[/\\]$/.test(trimmed);
  const looksLikeMdFile = /\.md$/i.test(trimmed);
  if (fs.existsSync(resolvedPath)) {
    return fs.statSync(resolvedPath).isDirectory();
  }
  if (endsWithSep) return true;
  if (!looksLikeMdFile) return true;
  return false;
}

/**
 * 解析 export 第二参数：`.md` 文件路径，或仅目录（在目录下使用「飞书文档标题.md」）。
 * 视为目录：路径已存在且为目录；或以 /、\\ 结尾；或路径尚不存在且不以 .md 结尾。
 * 视为文件：路径已存在且为文件；或参数以 .md 结尾（含尚不存在的目标文件）。
 */
async function resolveExportMarkdownPath(docId, outputArg) {
  const raw = String(outputArg || '').trim();
  if (!raw) {
    const title = await clientGetDocumentTitle(docId);
    return path.resolve(process.cwd(), `${sanitizeFileName(title)}.md`);
  }

  const resolved = path.resolve(raw);

  if (isExportOutputDirectoryTarget(resolved, raw)) {
    fs.mkdirSync(resolved, { recursive: true });
    const title = await clientGetDocumentTitle(docId);
    return path.join(resolved, `${sanitizeFileName(title)}.md`);
  }

  return resolved;
}

function renderTableBlock(tableBlock, blockMap) {
  const cells = tableBlock?.table?.cells || [];
  const rowSize = Number(tableBlock?.table?.property?.row_size || 0);
  const colSize = Number(tableBlock?.table?.property?.column_size || 0);
  if (!rowSize || !colSize || cells.length === 0) return '';

  const matrix = [];
  for (let row = 0; row < rowSize; row++) {
    const rowCells = [];
    for (let col = 0; col < colSize; col++) {
      const cellId = cells[row * colSize + col];
      const cellBlock = blockMap.get(cellId);
      const text = (cellBlock?.children || [])
        .map((childId) => {
          const child = blockMap.get(childId);
          return renderInlineElements(getTextElementsFromBlock(child), { forTable: true });
        })
        .filter(Boolean)
        .join('<br>');
      rowCells.push(text || ' ');
    }
    matrix.push(rowCells);
  }

  const header = matrix[0];
  const bodyRows = matrix.slice(1);
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${new Array(colSize).fill('---').join(' | ')} |`,
    ...bodyRows.map((row) => `| ${row.join(' | ')} |`)
  ];
  return lines.join('\n');
}

/** 将高亮块子树导出为 GitHub Alert 语法（与 parseGitHubAlertBlocks 中 **title** 约定一致） */
function formatGitHubAlertExportMarkdown(kind, renderedChildMarkdown) {
  const raw = String(renderedChildMarkdown || '').trimEnd();
  const ls = raw.split('\n');
  if (ls.length === 0 || (ls.length === 1 && !ls[0].trim())) {
    return `> [!${kind}]`;
  }
  const m = ls[0].match(/^\*\*([^*]+)\*\*$/);
  let head = `> [!${kind}]`;
  let startIdx = 0;
  if (m && ls.length > 1 && ls[1].trim() === '') {
    head = `> [!${kind}] ${m[1].trim()}`;
    startIdx = 2;
  } else if (m && ls.length === 1) {
    head = `> [!${kind}] ${m[1].trim()}`;
    startIdx = 1;
  }
  const rest = ls.slice(startIdx).join('\n');
  const restLines = rest ? rest.split('\n') : [];
  const quoted = [head, ...restLines.map((l) => (!String(l).trim() ? '>' : `> ${l}`))];
  return quoted.join('\n');
}

function renderDocBlocksToMarkdown(docId, blocks, imagePathByToken, whiteboardMarkdownByToken = new Map()) {
  const blockMap = new Map(blocks.map((b) => [b.block_id, b]));
  const root = blockMap.get(docId) || blocks.find((b) => b.block_id === docId);
  const rootChildren = root?.children || [];
  let orderedCounter = 0;

  const renderBlock = (blockId, depth = 0, inQuote = false) => {
    const block = blockMap.get(blockId);
    if (!block) return '';

    const textElements = getTextElementsFromBlock(block);
    const text = renderInlineElements(textElements);
    const quotePrefix = inQuote ? `${'> '.repeat(Math.max(1, depth))}` : '';

    if (block.heading1 || block.heading2 || block.heading3 || block.heading4 || block.heading5 || block.heading6 || block.heading7 || block.heading8 || block.heading9) {
      const level = block.block_type >= 3 && block.block_type <= 11 ? (block.block_type - 2) : 1;
      return `${quotePrefix}${'#'.repeat(Math.max(1, Math.min(6, level)))} ${text}\n`;
    }
    if (block.text) {
      if (!text.trim() && !quotePrefix) return `${EMPTY_BLOCK_MARKER}\n`;
      return `${quotePrefix}${text}\n`;
    }
    if (block.bullet) {
      let result = `${quotePrefix}${'  '.repeat(depth)}- ${text}\n`;
      if (Array.isArray(block.children) && block.children.length > 0) {
        for (const childId of block.children) {
          result += renderBlock(childId, depth + 1, inQuote);
        }
      }
      return result;
    }
    if (block.ordered) {
      orderedCounter += 1;
      let result = `${quotePrefix}${'  '.repeat(depth)}${orderedCounter}. ${text}\n`;
      if (Array.isArray(block.children) && block.children.length > 0) {
        for (const childId of block.children) {
          result += renderBlock(childId, depth + 1, inQuote);
        }
      }
      return result;
    }
    if (block.quote) return `${quotePrefix || '> '}${text}\n`;
    if (block.callout || block.block_type === 19) {
      const kind = mapFeishuCalloutToAlertKind(block.callout || {});
      const raw = (block.children || []).map((cid) => renderBlock(cid, depth, false)).join('').trimEnd();
      return `${formatGitHubAlertExportMarkdown(kind, raw)}\n`;
    }
    if (block.quote_container) {
      const lines = (block.children || []).map((id) => renderBlock(id, depth + 1, true));
      return `${joinNonEmptyLines(lines)}\n`;
    }
    if (block.code) {
      return `${quotePrefix}\`\`\`\n${extractBlockText(block)}\n\`\`\`\n`;
    }
    if (block.board?.token || block.block_type === BOARD_BLOCK_TYPE) {
      const token = String(block.board?.token || '').trim();
      const snippet = token ? whiteboardMarkdownByToken.get(token) : '';
      return snippet ? `${quotePrefix}${snippet}\n` : '\n';
    }
    if (block.table) {
      return `${renderTableBlock(block, blockMap)}\n`;
    }
    if (block.image?.token) {
      const relPath = imagePathByToken.get(block.image.token);
      return relPath ? `${quotePrefix}![](${relPath})\n` : '\n';
    }

    if (Array.isArray(block.children) && block.children.length > 0) {
      const lines = block.children.map((id) => renderBlock(id, depth, inQuote));
      return `${joinNonEmptyLines(lines)}\n`;
    }
    return '';
  };

  const lines = [];
  for (const childId of rootChildren) {
    if (!blockMap.has(childId)) continue;
    const child = blockMap.get(childId);
    if (!child?.ordered) orderedCounter = 0;
    lines.push(renderBlock(childId).trimEnd());
  }
  return joinNonEmptyLines(lines);
}

async function exportDocToMarkdown(docId, outputPath, options = {}) {
  const blocks = await clientListBlocks(docId);
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('未读取到文档块数据');
  }

  const outputDir = path.dirname(outputPath);
  const assetsDir = path.join(outputDir, 'assets');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const tokens = [];
  for (const block of blocks) {
    if (block?.image?.token && !tokens.includes(block.image.token)) {
      tokens.push(block.image.token);
    }
  }

  const imagePathByToken = new Map();
  let index = 0;
  for (const token of tokens) {
    index += 1;
    const safeToken = String(token).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 10) || 'img';
    const fileName = `image-${String(index).padStart(3, '0')}-${safeToken}.png`;
    const relativePath = path.posix.join('assets', fileName);
    const absPath = path.join(assetsDir, fileName);
    imagePathByToken.set(token, relativePath);
    try {
      await clientDownloadMedia(token, absPath);
      console.log(`  🖼️  ✅ 下载图片: ${relativePath}`);
    } catch (e) {
      console.warn(`  🖼️  ⚠️ 下载失败(${token}): ${e.message}`);
    }
  }

  const whiteboardMarkdownByToken = await prefetchWhiteboardExports(blocks, options);
  const markdownBodyRaw = renderDocBlocksToMarkdown(docId, blocks, imagePathByToken, whiteboardMarkdownByToken);
  const markdownBody = normalizeMarkdownSpacing(markdownBodyRaw);
  const docFooter = `${FEISHU_DOC_ID_COMMENT_PREFIX}${docId} -->`;
  const finalMarkdown = `${markdownBody}\n\n${docFooter}\n`;
  fs.writeFileSync(outputPath, finalMarkdown, 'utf8');

  return {
    docId,
    outputPath,
    url: await getDocumentShareUrl(docId),
    imageCount: tokens.length
  };
}

// ============ 发布逻辑 ============

async function publish(
  markdownContent,
  title,
  sourceDir,
  imageRefs,
  placeholders,
  existingDocId = '',
  publishTarget = DEFAULT_PUBLISH_TARGET,
  sourceKey = '',
  specialQuoteBlocks = [],
  githubAlertBlocks = [],
  whiteboardBlocks = []
) {
  // Step 1: 创建空文档或覆盖已有文档
  let docId = existingDocId;
  let shareUrl = '';
  if (docId) {
    const resolved = await resolveExistingDocTarget(docId);
    docId = resolved.docId;
    shareUrl = resolved.shareUrl;
    try {
      // 先更新标题再清空内容：若标题更新失败，文档内容不受影响，可安全重试
      await updateDocumentTitle(docId, title);
      await clearDocumentContent(docId);
      if (!shareUrl) shareUrl = await getDocumentShareUrl(docId);
      console.log(`✅ 已清空文档内容: ${docId}`);
      console.log(`📝 已更新文档标题: ${title}`);
      console.log(`   ${shareUrl}`);
    } catch (e) {
      if (!isMissingDocumentError(e)) throw e;
      console.warn(`⚠️ 覆盖目标文档不存在或已删除（${docId}），将自动改为新建发布。`);
      docId = '';
      shareUrl = '';
    }
  }

  if (!docId) {
    let docResult;
    if (publishTarget?.mode === 'wiki') {
      docResult = await createWikiDocxNode({
        spaceId: publishTarget.spaceId,
        parentNodeToken: publishTarget.parentNodeToken || '',
        title
      });
    } else {
      docResult = await createDoc(title, '', publishTarget?.folderToken || '');
    }
    if (docResult?.error) {
      throw new Error(`创建文档失败: ${docResult.error}`);
    }
    docId = docResult?.doc_id || docResult?.data?.document?.document_id || docResult;
    shareUrl = docResult?.url || await getDocumentShareUrl(docId);
    console.log(`✅ 文档已创建: ${docId}`);
    console.log(`   ${shareUrl}`);
  }

  // Step 2: convert 全量 Markdown 为文档块
  const convertResult = await convertMarkdownToBlocks(markdownContent);
  if (convertResult.code !== 0) {
    throw new Error(`Markdown 转换失败: ${convertResult.msg}`);
  }

  const { first_level_block_ids, descendants } = extractConvertPayload(convertResult);
  let blockIdRelation = new Map();
  if (descendants.length > 0) {
    blockIdRelation = await insertDescendants(docId, first_level_block_ids, descendants);
    console.log(`  🧱 ✅ 已插入 ${descendants.length} 个嵌套块`);
  }

  const uploadCtx = createImageUploadContext(docId, CONFIG_BASE_DIR);
  const quoteImageCount = (specialQuoteBlocks || []).reduce((sum, s) => sum + s.items.filter(i => i.type === 'image').length, 0);
  const alertImageCount = (githubAlertBlocks || []).reduce((sum, a) => { const inner = replaceImagesWithPlaceholders(String(a.innerMarkdown || '')); return sum + inner.imageRefs.length; }, 0);
  const imageProgress = { done: 0, total: imageRefs.length + quoteImageCount + alertImageCount };

  await applySpecialQuoteBlocks(docId, descendants, blockIdRelation, specialQuoteBlocks, sourceDir, uploadCtx, imageProgress);

  await applyGitHubAlertBlocks(docId, descendants, blockIdRelation, githubAlertBlocks, sourceDir, uploadCtx, imageProgress);

  await applyFeishuWhiteboardBlocks(docId, descendants, blockIdRelation, whiteboardBlocks);

  await uploadImagePlaceholders(docId, descendants, blockIdRelation, imageRefs, placeholders, sourceDir, uploadCtx, imageProgress);

  persistImageUploadContext(uploadCtx);

  console.log(`\n${'='.repeat(50)}`);
  if (!shareUrl) shareUrl = await getDocumentShareUrl(docId);
  console.log(`📄 ${shareUrl}`);
  console.log(`📊 图片: ${imageProgress.done}/${imageProgress.total}`);

  // 记录 markdown -> doc_id 的映射：无论是新建还是通过 --doc-id 覆盖
  return docId;
}

// ============ 主入口 ============

function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'auth') {
    const config = readPublishConfig();
    if (!config?.app_id || !config?.app_secret) {
      console.error('❌ 未检测到 app_id/app_secret，请先执行 config 初始化。');
      process.exit(1);
    }

    const AUTH_FLAGS = new Set(['--code', '--manual-url', '--oauth-redirect-uri', '--oauth-scopes']);
    const readAuthFlagValue = (flag) => {
      const idx = args.indexOf(flag);
      if (idx < 0) return null;
      const value = args[idx + 1];
      if (value === undefined || String(value).trim() === '' || AUTH_FLAGS.has(String(value))) {
        console.error(`❌ 参数解析失败: ${flag} 需要一个有效值。`);
        process.exit(1);
      }
      return String(value);
    };

    const code = readAuthFlagValue('--code');
    const manualUrl = readAuthFlagValue('--manual-url');
    const oauthRedirectUri = readAuthFlagValue('--oauth-redirect-uri');
    const oauthScopes = readAuthFlagValue('--oauth-scopes');
    const redirectUri = oauthRedirectUri || 'http://localhost:3000/callback';
    const authOverrides = {};
    if (oauthRedirectUri) authOverrides.redirect_uri = oauthRedirectUri;
    if (oauthScopes) authOverrides.scopes = oauthScopes;

    if (!code) {
      const state = `publish-to-feishu-${Date.now()}`;
      const authUrl = clientGetOAuthAuthorizeUrl(config, state, authOverrides);
      const codeFromManualUrl = extractCodeFromUrlInput(manualUrl);
      if (codeFromManualUrl) {
        clientAuthorizeWithCode(codeFromManualUrl, config, redirectUri).then(() => {
          console.log('✅ OAuth 授权成功（手动录入回调 URL），user_access_token 已缓存。');
        }).catch((err) => {
          const detail = err?.stack || err?.message || JSON.stringify(err);
          console.error(`❌ OAuth 授权失败: ${detail}`);
          process.exit(1);
        });
        return;
      }

      // 默认自动模式：打开浏览器并等待本地回调
      console.log('🔐 正在启动 OAuth 自动授权...');
      console.log('🌐 浏览器已尝试自动打开授权页，请在授权页完成授权操作。');
      console.log(`🔗 若浏览器未自动打开，请手动复制以下链接到浏览器中授权：${authUrl}`);
      console.log('⏳ 正在等待授权回调...');

      const opened = openBrowser(authUrl);
      if (!opened) {
        console.warn('⚠️ 未能自动打开浏览器，请手动打开上述授权链接。');
      }

      (async () => {
        try {
          const capturedCode = await waitForOAuthCodeFromCallback({ expectedState: state, timeoutMs: 120000 });
          await clientAuthorizeWithCode(capturedCode, config, redirectUri);
          console.log('✅ OAuth 授权成功（自动回调），user_access_token 已缓存。');
          return;
        } catch (e) {
          console.warn(`⚠️ 获取 code 失败：${e.message}`);
        }
      })().catch((err) => {
        const detail = err?.stack || err?.message || JSON.stringify(err);
        console.error(`❌ OAuth 授权失败: ${detail}`);
        process.exit(1);
      });
      return;
    }

    clientAuthorizeWithCode(code, config, redirectUri).then(() => {
      console.log('✅ OAuth 授权成功（--code），user_access_token 已缓存。');
    }).catch((err) => {
      const detail = err?.stack || err?.message || JSON.stringify(err);
      console.error(`❌ OAuth 授权失败: ${detail}`);
      process.exit(1);
    });
    return;
  }

  if (args[0] === 'export') {
    const noMermaid = args.includes('--no-mermaid');
    const positional = args.slice(1).filter((a) => !String(a).startsWith('--'));
    const docId = positional[0] || '';
    const outputFile = positional[1] || '';
    if (!docId) {
      console.error('❌ 用法: publish-to-feishu export <doc-id> [output.md | output-dir] [--no-mermaid]');
      process.exit(1);
    }

    const config = readPublishConfig();

    console.log(`📥 导出文档: ${docId}`);
    if (noMermaid) {
      console.log('📋 已禁用 mermaid 脑图转换：画板将导出为 JSON 节点');
    }
    (async () => {
      let outputPath = '';
      if (outputFile) {
        const resolvedArg = path.resolve(outputFile.trim());
        outputPath = await resolveExportMarkdownPath(docId, outputFile);
        if (resolvedArg === path.dirname(outputPath)) {
          console.log(`📝 输出目录: ${resolvedArg}（默认文件名: ${path.basename(outputPath)}）`);
        }
      } else {
        outputPath = await resolveExportMarkdownPath(docId, '');
        console.log(`📝 未指定输出路径，默认使用文档标题: ${path.basename(outputPath)}`);
      }

      console.log(`📝 输出文件: ${outputPath}`);
      const result = await exportDocToMarkdown(docId, outputPath, { mermaidMindmap: !noMermaid });
      console.log(`\n${'='.repeat(50)}`);
      console.log(`📄 ${result.url}`);
      console.log(`📦 图片: ${result.imageCount}`);
      console.log(`💾 已保存: ${result.outputPath}`);
      console.log('\n🎉 导出完成!');
    })().catch((err) => {
      const detail = err?.stack || err?.message || JSON.stringify(err);
      console.error(`\n❌ 导出失败: ${detail}`);
      process.exit(1);
    });
    return;
  }

  if (args[0] === 'config') {
    const CONFIG_FLAGS = new Set(['--app-id', '--app-secret', '--default-folder-token', '--default-publish-path', '--help', '-h']);
    const readOptionalFlagValueStrict = (flag) => {
      const idx = args.indexOf(flag);
      if (idx < 0) return null;
      const value = args[idx + 1];
      if (value === undefined || String(value).trim() === '' || CONFIG_FLAGS.has(String(value))) {
        console.error(`❌ 参数解析失败: ${flag} 需要一个有效值。`);
        console.error(`   示例: publish-to-feishu config ${flag} <value>`);
        process.exit(1);
      }
      return String(value);
    };

    const current = readPublishConfig();
    const appId = readOptionalFlagValueStrict('--app-id');
    const appSecret = readOptionalFlagValueStrict('--app-secret');
    const folderToken = readOptionalFlagValueStrict('--default-folder-token');
    const defaultPublishPath = readOptionalFlagValueStrict('--default-publish-path');

    if (appId === null && appSecret === null && folderToken === null && defaultPublishPath === null) {
      console.log(JSON.stringify(maskConfigSecrets(current), null, 2));
      return;
    }

    const next = { ...current };
    if (appId !== null) next.app_id = appId;
    if (appSecret !== null) next.app_secret = appSecret;
    if (folderToken !== null) {
      next.default_folder_token = folderToken;
      delete next.folder_token;
    }
    if (defaultPublishPath !== null) next.default_publish_path = defaultPublishPath;

    writePublishConfig(next);
    console.log(`✅ 配置已写入: ${PUBLISH_CONFIG_PATH}`);
    console.log(JSON.stringify(maskConfigSecrets(next), null, 2));
    return;
  }

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`
用法: publish-to-feishu <markdown文件> [选项]
      publish-to-feishu auth [--code <oauth_code>] [--manual-url <callback_url>] [--oauth-redirect-uri <uri>] [--oauth-scopes <scopes>]
      publish-to-feishu export <doc-id> [output.md | output-dir] [--no-mermaid]
      publish-to-feishu config [选项]

主命令选项:
  --title, -t <标题>     文档标题（优先级：参数 > 首行 H1 > 文件名）
  --doc-id <id>          指定要覆盖发布的文档 ID（优先级高于自动映射）
  --publish-path <path>  推荐：发布路径，支持 drive:<folder_token> / wiki-root:<space_id> / wiki-under:<node_token>
  --folder-token <token> [已废弃] 创建文档时指定父文件夹 token（仅兼容旧用法，建议改用 --publish-path）
  --dry-run              只解析不发布，显示段落结构
  --no-mermaid           保留 mermaid 代码块原样发布，不转换为飞书画板

覆盖发布规则:
  - 当传入 --doc-id，或 Markdown 文末存在 <!-- feishu-doc-id: ... --> 时，执行“覆盖发布”
  - 覆盖发布会忽略 --publish-path / --folder-token / default_publish_path / default_folder_token
  - 仅在新建发布时，发布路径/位置参数才会生效

config 子命令选项:
  --app-id <id>          (config 子命令) 设置 Feishu app_id（可选，已内置公司共享应用）
  --app-secret <secret>  (config 子命令) 设置 Feishu app_secret（可选，已内置公司共享应用）
  --default-publish-path <path> (config 子命令) 推荐：设置默认发布路径（优先级最高）
  --default-folder-token <token> (config 子命令) [已废弃] 设置默认发布文件夹 token（仅兼容旧配置）

export 子命令:
  export <doc-id> [output.md | output-dir]  导出飞书文档为本地 Markdown（图片下载到同目录 assets/）
                              不传第二参数时：当前目录下使用「飞书文档标题.md」
                              第二参数为目录（已存在目录、以 / 或 \\ 结尾、或不以 .md 结尾的新路径）时：
                                在该目录下写入「飞书文档标题.md」（目录不存在则创建）
                              第二参数以 .md 结尾或指向已有文件时：按完整文件路径写入
                              仅含单个思维导图的画板默认导出为 \`\`\`mermaid 脑图代码块
                              --no-mermaid           禁用 mermaid 脑图转换，画板一律导出为 JSON 节点
                              文末自动追加: <!-- feishu-doc-id: <doc-id> -->
                              空 block 与段落间距会按 Markdown 规则自动规范化

auth 子命令:
  auth                        默认自动模式：打开授权页并监听本地回调 http://localhost:3000/callback
  auth --manual-url <url>     备用手动模式：粘贴回调 URL，自动提取 code 后授权
  auth --code <oauth_code>    直接使用 code 授权（兼容模式）
  auth --oauth-redirect-uri <uri>  本次授权使用的 redirect_uri（默认 http://localhost:3000/callback）
  auth --oauth-scopes <scopes>      本次授权使用的 scope（空格或逗号分隔，默认使用内置 scope）

示例:
  publish-to-feishu config --app-id cli_xxx --app-secret xxx --default-publish-path "drive:fldcnxxx"
  publish-to-feishu config --default-publish-path "wiki-under:wikcnxxxx"
  publish-to-feishu config
  publish-to-feishu auth
  publish-to-feishu auth --manual-url "http://localhost:3000/callback?code=xxx&state=yyy"
  publish-to-feishu auth --code xxxxx
  publish-to-feishu auth --oauth-redirect-uri "https://myapp.com/callback" --oauth-scopes "docx:document offline_access"
  publish-to-feishu export doxcnxxxx
  (cd sample && publish-to-feishu export doxcnxxxx)
  publish-to-feishu export doxcnxxxx ./exports/文档.md
  publish-to-feishu export doxcnxxxx ./exports
  publish-to-feishu export doxcnxxxx ./exports/
  publish-to-feishu 协作文档/权限系统1.0.md
  publish-to-feishu 协作文档/权限系统1.0.md --title "权限系统 v2"
  publish-to-feishu 协作文档/权限系统1.0.md --doc-id doxcnxxxx
  publish-to-feishu 协作文档/权限系统1.0.md --publish-path "drive:fldcnxxxx"
  publish-to-feishu 协作文档/权限系统1.0.md --publish-path "wiki-root:7354839001"
  publish-to-feishu 协作文档/权限系统1.0.md --publish-path "wiki-under:wikcnxxxx"
  publish-to-feishu 协作文档/权限系统1.0.md --dry-run
`);
    process.exit(0);
  }

  const filePath = path.resolve(args[0]);
  const docIdIdx = args.indexOf('--doc-id');
  const dryRun = args.includes('--dry-run');
  const noMermaid = args.includes('--no-mermaid');

  const MAIN_FLAGS = new Set(['--title', '-t', '--doc-id', '--folder-token', '--publish-path', '--dry-run', '--no-mermaid', '--help', '-h', 'config']);
  const readOptionalFlagValueStrict = (flag) => {
    const idx = args.indexOf(flag);
    if (idx < 0) return null;
    const value = args[idx + 1];
    if (value === undefined || String(value).trim() === '' || MAIN_FLAGS.has(String(value))) {
      console.error(`❌ 参数解析失败: ${flag} 需要一个有效值。`);
      console.error(`   示例: publish-to-feishu \"<markdown文件>\" ${flag} <value>`);
      process.exit(1);
    }
    return String(value);
  };

  const explicitDocId = readOptionalFlagValueStrict('--doc-id') ?? '';

  const explicitTitleLong = readOptionalFlagValueStrict('--title');
  const explicitTitleShort = readOptionalFlagValueStrict('-t');
  const explicitTitle = explicitTitleLong !== null ? explicitTitleLong : explicitTitleShort;
  const sourceKey = path.resolve(filePath);
  let existingDocId = docIdIdx >= 0 ? explicitDocId : '';
  const explicitFolderToken = readOptionalFlagValueStrict('--folder-token');
  const explicitPublishPath = readOptionalFlagValueStrict('--publish-path');

  const config = readPublishConfig();
  const effectivePublishPath = resolvePublishPathFromInputs(explicitPublishPath, config);

  if (!fs.existsSync(filePath)) {
    console.error(`❌ 文件不存在: ${filePath}`);
    process.exit(1);
  }

  const originalMarkdown = fs.readFileSync(filePath, 'utf8');
  const docIdFromComment = extractDocIdFromMarkdown(originalMarkdown);
  const markdownWithoutDocIdComment = stripDocIdComment(originalMarkdown);
  if (docIdIdx < 0 && docIdFromComment) {
    existingDocId = docIdFromComment;
  }

  // 标题优先级：--title/-t 参数 > 首行 H1 > 文件名
  const firstH1 = extractFirstH1(markdownWithoutDocIdComment);
  const titleSource = explicitTitle !== null ? '参数'
    : firstH1.title ? '首行 H1'
    : '文件名';
  const title = explicitTitle !== null ? explicitTitle
    : firstH1.title || path.basename(filePath, path.extname(filePath));

  // 发布时要去掉尾部 doc-id 注释，否则会被 convert 进飞书正文；首行 H1 已提取为文档标题，正文不再重复
  let content = firstH1.rest;
  content = normalizeObsidianImages(content);
  const githubAlertParsed = parseGitHubAlertBlocks(content);
  const specialQuoteParsed = parseSpecialQuoteBlocks(githubAlertParsed.content);
  const whiteboardParsed = parseFeishuWhiteboardBlocks(specialQuoteParsed.content, {
    mermaidMindmap: !noMermaid
  });
  const transformed = replaceImagesWithPlaceholders(whiteboardParsed.content);

  const imageRefs = transformed.imageRefs.length > 0 ? transformed.imageRefs : parseImageReferences(content);
  const publishContent = transformed.content;
  const sourceDir = path.dirname(filePath);
  const imageCount = imageRefs.length + specialQuoteParsed.blocks.reduce((sum, s) => sum + s.items.filter(i => i.type === 'image').length, 0) + githubAlertParsed.blocks.reduce((sum, a) => { const inner = replaceImagesWithPlaceholders(String(a.innerMarkdown || '')); return sum + inner.imageRefs.length; }, 0);

  console.log(`📄 文件: ${args[0]}`);
  console.log(`📝 标题: ${title}（来源: ${titleSource}）`);
  console.log(`📦 图片引用: ${imageCount} 张`);
  if (existingDocId) {
    console.log(`📍 发布方式: 覆盖已有文档 (${existingDocId})`);
  } else {
    if (effectivePublishPath) {
      const parsed = parsePublishPath(effectivePublishPath);
      console.log(`📍 发布路径: ${describePublishTarget(parsed)}`);
    } else {
      const folderTokenForDisplay = explicitFolderToken !== null
        ? explicitFolderToken
        : String(config.default_folder_token || '');
      if (String(folderTokenForDisplay).trim()) {
        console.log(`📍 发布位置: ${describePublishTarget({ mode: 'drive', folderToken: folderTokenForDisplay })}`);
      } else {
        console.log('📍 发布位置: 我的文档库（Wiki）根目录');
      }
    }
  }

  if (dryRun) {
    console.log(`\n${'─'.repeat(50)}`);
    console.log('图片引用:');
    imageRefs.forEach((ref, i) => console.log(`  [${i}] ${ref.file} -> ${ref.token || 'N/A'}`));
    if (githubAlertParsed.blocks.length > 0) {
      console.log(`GitHub Alert: ${githubAlertParsed.blocks.length} 块 (${githubAlertParsed.blocks.map((b) => b.kind).join(', ')})`);
    }
    if (whiteboardParsed.blocks.length > 0) {
      const mermaidCount = whiteboardParsed.blocks.filter((b) => b.kind === 'mermaid').length;
      const jsonCount = whiteboardParsed.blocks.length - mermaidCount;
      if (jsonCount > 0) {
        console.log(`飞书画板 JSON: ${jsonCount} 块`);
      }
      if (mermaidCount > 0) {
        console.log(`Mermaid 脑图: ${mermaidCount} 块`);
      }
    }
    if (existingDocId) {
      console.log(`发布目标: 覆盖已有文档 (${existingDocId})`);
    } else {
      if (effectivePublishPath) {
        console.log(`发布目标: ${describePublishTarget(parsePublishPath(effectivePublishPath))}`);
      } else {
        const folderTokenForDisplay = explicitFolderToken !== null
          ? explicitFolderToken
          : String(config.default_folder_token || '');
        if (String(folderTokenForDisplay).trim()) {
          console.log(`发布目标: ${describePublishTarget({ mode: 'drive', folderToken: folderTokenForDisplay })}`);
        } else {
          console.log('发布目标: 我的文档库（Wiki）根目录');
        }
      }
    }
    return;
  }

  console.log(`\n${'='.repeat(50)}`);
  resolvePublishTarget({
    publishPathValue: effectivePublishPath,
    explicitFolderToken,
    config,
    fetchWikiNode: true
  }).then((target) => {
    return publish(
      publishContent,
      title,
      sourceDir,
      imageRefs,
      transformed.placeholders,
      existingDocId,
      target,
      sourceKey,
      specialQuoteParsed.blocks,
      githubAlertParsed.blocks,
      whiteboardParsed.blocks
    );
  }).then((publishedDocId) => {
    // 发布成功后：把 doc-id 写回本地 markdown（追加到最后一行注释）
    if (sourceKey) {
      try {
        const newMarkdown = updateMarkdownDocIdComment(markdownWithoutDocIdComment, publishedDocId);
        fs.writeFileSync(filePath, newMarkdown, 'utf8');
      } catch (e) {
        console.warn(`⚠️ 写回 markdown doc-id 失败（不影响飞书发布成功）：${e?.message || e}`);
      }
    }
    console.log(`\n🎉 发布完成!`);
  }).catch(err => {
    const detail = err?.stack || err?.message || JSON.stringify(err);
    console.error(`\n❌ 发布失败: ${detail}`);
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  parsePublishPath,
  resolvePublishPathFromInputs,
  resolvePublishTarget,
  extractWikiNodeTokenFromUrl,
  parseGitHubAlertBlocks,
  mapFeishuCalloutToAlertKind,
  formatGitHubAlertExportMarkdown,
  renderDocBlocksToMarkdown,
  isExportOutputDirectoryTarget,
  parseFeishuWhiteboardBlocks,
  buildWhiteboardEnvelope,
  formatWhiteboardMarkdown,
  buildImportPlan,
  prepareNodesForImport,
  isFeishuWhiteboardPayload: require('./feishu-whiteboard.js').isFeishuWhiteboardPayload,
  prefetchWhiteboardExports,
  extractHtmlImgAttrs,
  extractImageFromMatch,
  replaceImagesWithPlaceholders,
  parseImageReferences,
  parseSpecialQuoteBlocks
};
