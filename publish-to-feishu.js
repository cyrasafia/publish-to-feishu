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
  createDoc,
  convertMarkdownToBlocks: clientConvertMarkdownToBlocks,
  insertDescendants: clientInsertDescendants,
  clearDocumentContent: clientClearDocumentContent,
  getBlockData: clientGetBlockData,
  createImageBlockAt: clientCreateImageBlockAt,
  deleteChildByIndex: clientDeleteChildByIndex,
  uploadImageMaterialToBlock: clientUploadImageMaterialToBlock
} = require('./feishu-doc-client.js');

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
const PUBLISH_STATE_PATH = path.join(CONFIG_BASE_DIR, '.publish-state.json');

function ensureDirForFile(filePath) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
}

// ============ 常量 ============

const IMAGE_PATTERN = /!\[\[([^\]]+\.(?:png|jpe?g|gif|webp|bmp|svg))\]\]|!\[[^\]]*\]\(([^)]+)\)/gi;
const OBSIDIAN_IMAGE_PATTERN = /!\[\[([^\]]+\.(?:png|jpe?g|gif|webp|bmp|svg))\]\]/gi;
const FEISHU_DOC_ID_COMMENT_ANY_RE = /<!--\s*feishu-doc-id:\s*([A-Za-z0-9_-]+)\s*-->/g;
const FEISHU_DOC_ID_COMMENT_PREFIX = '<!-- feishu-doc-id: ';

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
    const obsidianPath = match[1];
    const markdownPathRaw = match[2];
    let imagePath = obsidianPath || markdownPathRaw || '';

    // 处理标准 markdown 图片中的可选 title: ![](path "title")
    if (!obsidianPath && markdownPathRaw) {
      imagePath = markdownPathRaw.replace(/\s+["'][^"']*["']\s*$/, '');
    }

    refs.push({ file: imagePath.trim() });
  }
  return refs;
}

function normalizeObsidianImages(content) {
  return content.replace(OBSIDIAN_IMAGE_PATTERN, (_m, filePath) => `![](${filePath})`);
}

function extractImagePathFromMatch(match) {
  const obsidianPath = match[1];
  const markdownPathRaw = match[2];
  let imagePath = obsidianPath || markdownPathRaw || '';
  if (!obsidianPath && markdownPathRaw) {
    imagePath = markdownPathRaw.replace(/\s+["'][^"']*["']\s*$/, '');
  }
  return imagePath.trim();
}

function replaceImagesWithPlaceholders(content) {
  const imageRefs = [];
  const placeholders = [];
  const replaced = content.replace(IMAGE_PATTERN, (...args) => {
    const imagePath = extractImagePathFromMatch(args);
    const index = imageRefs.length;
    const token = `FEISHU_IMAGE_TOKEN_${index}`;
    imageRefs.push({ file: imagePath, token });
    placeholders.push(token);
    return `\n${token}\n`;
  });
  return { content: replaced, imageRefs, placeholders };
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
    const obsidianPath = match[1];
    const markdownPathRaw = match[2];
    let imagePath = obsidianPath || markdownPathRaw || '';
    if (!obsidianPath && markdownPathRaw) {
      imagePath = markdownPathRaw.replace(/\s+["'][^"']*["']\s*$/, '');
    }
    segments.push({ type: 'image', file: imagePath.trim() });
    lastEnd = match.index + match[0].length;
  }

  if (lastEnd < content.length) {
    segments.push({ type: 'text', content: content.slice(lastEnd) });
  }
  return segments;
}

function stripH1(content) {
  const lines = content.split('\n');
  if (lines[0] && lines[0].startsWith('# ')) {
    return lines.slice(1).join('\n').replace(/^\n+/, '');
  }
  return content;
}

function readPublishConfig() {
  try {
    if (!fs.existsSync(PUBLISH_CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(PUBLISH_CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function writePublishConfig(config) {
  ensureDirForFile(PUBLISH_CONFIG_PATH);
  fs.writeFileSync(PUBLISH_CONFIG_PATH, JSON.stringify(config, null, 2));
}

function readPublishState() {
  try {
    if (!fs.existsSync(PUBLISH_STATE_PATH)) return {};
    return JSON.parse(fs.readFileSync(PUBLISH_STATE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function writePublishState(state) {
  ensureDirForFile(PUBLISH_STATE_PATH);
  fs.writeFileSync(PUBLISH_STATE_PATH, JSON.stringify(state, null, 2));
}

function validateInitializedConfig(config) {
  return Boolean(config?.app_id && config?.app_secret && config?.default_folder_token);
}

function parseOptionValue(args, optionName) {
  const idx = args.indexOf(optionName);
  return idx >= 0 ? (args[idx + 1] || '') : '';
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
  if (copy.table?.property?.merge_info) {
    copy.table = {
      ...copy.table,
      property: {
        ...copy.table.property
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

async function uploadImageMaterialToBlock(docId, blockId, imagePath, width = 600, align = 1, height = -1) {
  return clientUploadImageMaterialToBlock(docId, blockId, imagePath, width, align, height);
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

async function deleteChildByIndex(docId, parentId, index) {
  return clientDeleteChildByIndex(docId, parentId, index);
}

async function clearDocumentContent(docId) {
  return clientClearDocumentContent(docId);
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

// ============ 发布逻辑 ============

async function publish(markdownContent, title, sourceDir, imageRefs, placeholders, existingDocId = '', folderToken = '', sourceKey = '') {
  // Step 1: 创建空文档或覆盖已有文档
  let docId = existingDocId;
  if (docId) {
    await clearDocumentContent(docId);
    console.log(`✅ 已清空文档内容: ${docId}`);
    console.log(`   https://www.feishu.cn/docx/${docId}`);
  } else {
    const docResult = await createDoc(title, '', folderToken);
    if (docResult?.error) {
      throw new Error(`创建文档失败: ${docResult.error}`);
    }
    docId = docResult?.doc_id || docResult?.data?.document?.document_id || docResult;
    console.log(`✅ 文档已创建: ${docId}`);
    console.log(`   ${docResult?.url || `https://www.feishu.cn/docx/${docId}`}`);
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

  // Step 3: 按占位符原位插图（创建图片块 -> 上传素材 -> 删除占位块）
  const totalImages = imageRefs.length;
  let uploaded = 0;
  if (totalImages > 0) {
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

        const size = getDisplaySize(imagePath, 600);
        const imageBlockId = await createImageBlockAt(docId, parentId, index, size.width, size.height);
        await uploadImageMaterialToBlock(docId, imageBlockId, imagePath, size.width, 1, size.height);
        await deleteChildByIndex(docId, parentId, index + 1);
        uploaded++;
        console.log(`  🖼️  ✅ [${uploaded}/${totalImages}] ${ref.file}`);
      } catch (e) {
        console.error(`  🖼️  ❌ ${ref.file}: ${e.message}`);
      }
    }
  }

  console.log(`\n${'='.repeat(50)}`);
  console.log(`📄 https://www.feishu.cn/docx/${docId}`);
  console.log(`📊 图片: ${uploaded}/${totalImages}`);

  // 记录 markdown -> doc_id 的映射：无论是新建还是通过 --doc-id 覆盖
  if (sourceKey) {
    const state = readPublishState();
    state[sourceKey] = { doc_id: docId, updated_at: Date.now() };
    writePublishState(state);
  }
  return docId;
}

// ============ 主入口 ============

function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'config') {
    const CONFIG_FLAGS = new Set(['--app-id', '--app-secret', '--default-folder-token', '--help', '-h']);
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

    if (appId === null && appSecret === null && folderToken === null) {
      console.log(JSON.stringify(current, null, 2));
      return;
    }

    const next = { ...current };
    if (appId !== null) next.app_id = appId;
    if (appSecret !== null) next.app_secret = appSecret;
    if (folderToken !== null) {
      next.default_folder_token = folderToken;
      delete next.folder_token;
    }

    writePublishConfig(next);
    console.log(`✅ 配置已写入: ${PUBLISH_CONFIG_PATH}`);
    console.log(JSON.stringify(next, null, 2));
    return;
  }

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`
用法: publish-to-feishu <markdown文件> [选项]
      publish-to-feishu config [选项]

主命令选项:
  --title, -t <标题>     文档标题（默认使用文件名）
  --doc-id <id>          指定要覆盖发布的文档 ID（优先级高于自动映射）
  --folder-token <token> 创建文档时指定父文件夹 token（不传则用 publish-config.json 的 default_folder_token）
  --dry-run              只解析不发布，显示段落结构

config 子命令选项:
  --app-id <id>          (config 子命令) 设置 Feishu app_id
  --app-secret <secret>  (config 子命令) 设置 Feishu app_secret
  --default-folder-token <token> (config 子命令) 设置默认发布文件夹 token

示例:
  publish-to-feishu config --app-id cli_xxx --app-secret xxx --default-folder-token fldcnxxx
  publish-to-feishu config
  publish-to-feishu 协作文档/权限系统1.0.md
  publish-to-feishu 协作文档/权限系统1.0.md --title "权限系统 v2"
  publish-to-feishu 协作文档/权限系统1.0.md --doc-id doxcnxxxx
  publish-to-feishu 协作文档/权限系统1.0.md --folder-token fldcnxxxx
  publish-to-feishu 协作文档/权限系统1.0.md --dry-run
`);
    process.exit(0);
  }

  const filePath = path.resolve(args[0]);
  const titleIdx = args.indexOf('--title');
  const titleShortIdx = args.indexOf('-t');
  const docIdIdx = args.indexOf('--doc-id');
  const folderTokenIdx = args.indexOf('--folder-token');
  const dryRun = args.includes('--dry-run');

  const MAIN_FLAGS = new Set(['--title', '-t', '--doc-id', '--folder-token', '--dry-run', '--help', '-h', 'config']);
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
  const title = explicitTitleLong !== null ? explicitTitleLong
               : explicitTitleShort !== null ? explicitTitleShort
               : path.basename(filePath, path.extname(filePath));
  const sourceKey = path.resolve(filePath);
  const state = readPublishState();
  let existingDocId = docIdIdx >= 0 ? explicitDocId : (state[sourceKey]?.doc_id || '');
  const explicitFolderToken = readOptionalFlagValueStrict('--folder-token');

  const config = readPublishConfig();
  if (!validateInitializedConfig(config)) {
    console.error('❌ 未检测到初始化配置，请先执行 config 初始化。');
    console.error('   示例: publish-to-feishu config --app-id <id> --app-secret <secret> --default-folder-token <token>');
    process.exit(1);
  }

  const defaultFolderToken = config.default_folder_token || '';
  const folderToken = explicitFolderToken !== null ? explicitFolderToken : defaultFolderToken;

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

  // 发布时要去掉尾部 doc-id 注释，否则会被 convert 进飞书正文
  let content = markdownWithoutDocIdComment;
  content = stripH1(content);
  content = normalizeObsidianImages(content);
  const transformed = replaceImagesWithPlaceholders(content);

  const imageRefs = transformed.imageRefs.length > 0 ? transformed.imageRefs : parseImageReferences(content);
  const publishContent = transformed.content;
  const sourceDir = path.dirname(filePath);
  const imageCount = imageRefs.length;

  console.log(`📄 文件: ${args[0]}`);
  console.log(`📝 标题: ${title}`);
  console.log(`📦 图片引用: ${imageCount} 张`);

  if (dryRun) {
    console.log(`\n${'─'.repeat(50)}`);
    console.log('图片引用:');
    imageRefs.forEach((ref, i) => console.log(`  [${i}] ${ref.file} -> ${ref.token || 'N/A'}`));
    return;
  }

  console.log(`\n${'='.repeat(50)}`);
  publish(publishContent, title, sourceDir, imageRefs, transformed.placeholders, existingDocId, folderToken, sourceKey).then((publishedDocId) => {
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

main();
