/**
 * 飞书画板 JSON envelope 编解码与 Markdown 解析
 */

const WHITEBOARD_SCHEMA_VERSION = '1.0';
const BOARD_BLOCK_TYPE = 43;
const WHITEBOARD_MARKER_PREFIX = 'FEISHU_WHITEBOARD_BLOCK_';

const JSON_FENCE_OPEN_RE = /^```json\s*$/i;
const FENCE_CLOSE_RE = /^```\s*$/;

const NODE_READONLY_FIELDS = ['locked', 'children', 'syntax'];

function isFeishuWhiteboardPayload(obj) {
  return (
    obj != null &&
    typeof obj === 'object' &&
    obj.feishu_whiteboard === WHITEBOARD_SCHEMA_VERSION &&
    Array.isArray(obj.nodes)
  );
}

function pickBoardMeta(blockBoard = {}) {
  const meta = {};
  if (blockBoard.align != null) meta.align = blockBoard.align;
  if (blockBoard.width != null) meta.width = blockBoard.width;
  if (blockBoard.height != null) meta.height = blockBoard.height;
  return meta;
}

function buildWhiteboardEnvelope(boardMeta, nodes) {
  const board = pickBoardMeta(boardMeta || {});
  if (board.align == null) board.align = 2;
  return {
    feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
    board,
    nodes: Array.isArray(nodes) ? nodes : []
  };
}

function formatWhiteboardMarkdown(envelope) {
  const json = JSON.stringify(envelope, null, 2);
  return `\`\`\`json\n${json}\n\`\`\``;
}

function buildBoardBlockPayload(boardMeta = {}) {
  const board = pickBoardMeta(boardMeta || {});
  if (board.align == null) board.align = 2;
  return {
    block_type: BOARD_BLOCK_TYPE,
    board
  };
}

function parseFeishuWhiteboardBlocks(content) {
  const lines = String(content || '').split('\n');
  const out = [];
  const blocks = [];
  let seq = 0;
  let i = 0;

  while (i < lines.length) {
    if (!JSON_FENCE_OPEN_RE.test(String(lines[i]).trim())) {
      out.push(lines[i]);
      i++;
      continue;
    }

    i++;
    const bodyLines = [];
    while (i < lines.length && !FENCE_CLOSE_RE.test(String(lines[i]).trim())) {
      bodyLines.push(lines[i]);
      i++;
    }
    if (i < lines.length) i++;

    const body = bodyLines.join('\n');
    let envelope = null;
    try {
      const parsed = JSON.parse(body);
      if (isFeishuWhiteboardPayload(parsed)) {
        envelope = parsed;
      }
    } catch {
      envelope = null;
    }

    if (envelope) {
      const marker = `${WHITEBOARD_MARKER_PREFIX}${seq++}`;
      blocks.push({ marker, envelope });
      out.push(marker);
    } else {
      out.push('```json');
      for (const line of bodyLines) out.push(line);
      out.push('```');
    }
  }

  return { content: out.join('\n'), blocks };
}

function indexNodesById(nodes) {
  const byId = new Map();
  for (const node of nodes || []) {
    if (node?.id) byId.set(node.id, node);
  }
  return byId;
}

/** 收集 syntax 画板块及其展开子树（mind_map 等），避免 raw API 重复导入 */
function collectSyntaxSubtreeIds(nodes) {
  const byId = indexNodesById(nodes);
  const excluded = new Set();
  const syntaxRoots = (nodes || []).filter((n) => n?.syntax?.code);

  for (const root of syntaxRoots) {
    if (root.id) excluded.add(root.id);
    const queue = [...(root.children || [])];
    const seen = new Set();
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      excluded.add(id);
      const node = byId.get(id);
      if (!node) continue;
      const nested = [
        ...(node.mind_map_node?.children || []),
        ...(node.mind_map?.children || [])
      ];
      for (const childId of nested) queue.push(childId);
    }
  }

  return excluded;
}

function normalizeSyntaxStyleType(styleType) {
  const n = Number(styleType);
  if (n === 1 || n === 2) return n;
  return 1;
}

function buildImportPlan(nodes) {
  const all = Array.isArray(nodes) ? nodes : [];
  const excluded = collectSyntaxSubtreeIds(all);
  const syntaxImports = all
    .filter((n) => n?.syntax?.code)
    .map((n) => ({
      code: String(n.syntax.code),
      syntaxType: Number(n.syntax.syntax_type) || 2,
      diagramType: Number(n.syntax.diagram_type) || 0,
      styleType: normalizeSyntaxStyleType(n.syntax.style_type)
    }));
  const rawNodes = all.filter((n) => !n.id || !excluded.has(n.id));
  return {
    syntaxImports,
    rawNodes,
    excludedIds: [...excluded]
  };
}

function deepCleanNodeForImport(node) {
  if (!node || typeof node !== 'object') return null;
  const copy = JSON.parse(JSON.stringify(node));
  for (const key of NODE_READONLY_FIELDS) {
    delete copy[key];
  }
  if (!copy.type) return null;
  return copy;
}

function sortNodesForImport(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = new Map(list.filter((n) => n.id).map((n) => [n.id, n]));
  const connectors = [];
  const others = [];

  for (const node of list) {
    if (node.type === 'connector') connectors.push(node);
    else others.push(node);
  }

  const sorted = [];
  const remaining = [...others];
  const placed = new Set();
  let guard = 0;

  while (remaining.length > 0 && guard++ < list.length * 3) {
    let progress = false;
    for (let i = remaining.length - 1; i >= 0; i--) {
      const node = remaining[i];
      const parentId = node.parent_id;
      if (!parentId || placed.has(parentId) || !byId.has(parentId)) {
        sorted.push(node);
        if (node.id) placed.add(node.id);
        remaining.splice(i, 1);
        progress = true;
      }
    }
    if (!progress) {
      sorted.push(...remaining);
      break;
    }
  }

  return [...sorted, ...connectors];
}

function prepareNodesForImport(nodes) {
  if (!Array.isArray(nodes)) return [];
  const cleaned = nodes.map(deepCleanNodeForImport).filter(Boolean);
  return sortNodesForImport(cleaned);
}

module.exports = {
  WHITEBOARD_SCHEMA_VERSION,
  BOARD_BLOCK_TYPE,
  WHITEBOARD_MARKER_PREFIX,
  isFeishuWhiteboardPayload,
  pickBoardMeta,
  buildWhiteboardEnvelope,
  formatWhiteboardMarkdown,
  buildBoardBlockPayload,
  parseFeishuWhiteboardBlocks,
  collectSyntaxSubtreeIds,
  buildImportPlan,
  deepCleanNodeForImport,
  sortNodesForImport,
  prepareNodesForImport
};
