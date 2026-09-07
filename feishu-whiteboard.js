/**
 * 飞书画板 JSON envelope 编解码与 Markdown 解析
 */

const WHITEBOARD_SCHEMA_VERSION = '1.0';
const BOARD_BLOCK_TYPE = 43;
const WHITEBOARD_MARKER_PREFIX = 'FEISHU_WHITEBOARD_BLOCK_';

const JSON_FENCE_OPEN_RE = /^```json\s*$/i;
const MERMAID_FENCE_OPEN_RE = /^```mermaid\s*$/i;
const FENCE_CLOSE_RE = /^```\s*$/;

const MERMAID_SYNTAX_TYPE = 2;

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

/** 判断 mermaid 源码是否为脑图（首行非空行为 mindmap 关键字） */
function isMermaidMindmapCode(code) {
  const lines = String(code || '').split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    return t === 'mindmap';
  }
  return false;
}

/** mermaid 脑图节点文本转义：形状定界符转全角，换行转 <br/>，行首 %%/::: 转全角避免被解析为注释/类定义 */
function sanitizeMindmapLabel(text) {
  const FULLWIDTH_MAP = {
    '<': '＜', '>': '＞', '{': '｛', '}': '｝',
    '[': '［', ']': '］', '(': '（', ')': '）'
  };
  const rawLines = String(text ?? '').split(/\r?\n/);
  const lines = rawLines.map((line) => {
    const escaped = line.trim().replace(/[<>{}[\]()]/g, (ch) => FULLWIDTH_MAP[ch]);
    return escaped.replace(/^(%%+|:::+)/, (token) => token.replace(/%/g, '％').replace(/:/g, '：'));
  });
  const joined = lines.filter((line) => line !== '').join('<br/>');
  return joined || '-';
}

function getMindMapChildIds(node) {
  if (node?.mind_map_root) {
    return [
      ...(node.mind_map_root.right_children || []),
      ...(node.mind_map_root.left_children || [])
    ];
  }
  return [...(node?.mind_map_node?.children || [])];
}

/**
 * 画板节点 → mermaid 脑图源码。
 * 仅当画板只包含一个思维导图（syntax 包裹且覆盖全部节点，或纯 mind_map 节点树）时返回源码，否则返回 null。
 */
function whiteboardNodesToMermaidMindmap(nodes) {
  const all = Array.isArray(nodes) ? nodes : [];
  if (all.length === 0) return null;

  const syntaxRoots = all.filter((n) => n?.syntax?.code);
  if (syntaxRoots.length > 0) {
    if (syntaxRoots.length !== 1) return null;
    if (!isMermaidMindmapCode(syntaxRoots[0].syntax.code)) return null;
    const excluded = collectSyntaxSubtreeIds(all);
    const coversAll = all.every((n) => !n.id || excluded.has(n.id));
    return coversAll ? String(syntaxRoots[0].syntax.code).trim() : null;
  }

  if (!all.every((n) => n?.type === 'mind_map')) return null;
  const roots = all.filter((n) => n?.mind_map_root);
  if (roots.length !== 1) return null;
  const root = roots[0];
  const byId = indexNodesById(all);

  const seen = new Set();
  const visit = (id) => {
    if (!id || seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    for (const childId of getMindMapChildIds(byId.get(id))) visit(childId);
  };
  visit(root.id);
  const idCount = all.filter((n) => n.id).length;
  if (seen.size !== idCount) return null;

  const lines = ['mindmap'];
  const emitted = new Set();
  const emit = (node, depth) => {
    if (!node?.id || emitted.has(node.id)) return;
    emitted.add(node.id);
    const label = sanitizeMindmapLabel(node?.text?.text);
    const isRounded = node?.mind_map_root
      ? true
      : node?.mind_map_node?.type === 'mind_map_round_rect';
    const shape = node?.mind_map_root
      ? `root((${label}))`
      : isRounded
        ? `(${label})`
        : label;
    lines.push(`${'  '.repeat(depth)}${shape}`);
    for (const childId of getMindMapChildIds(node)) emit(byId.get(childId), depth + 1);
  };
  emit(root, 1);
  return lines.join('\n');
}

function formatMermaidMindmapMarkdown(code) {
  return `\`\`\`mermaid\n${String(code).trim()}\n\`\`\``;
}

/** 由 mermaid 脑图源码构造仅含 syntax 节点的画板 envelope（发布时经 plantuml API 导入） */
function buildMermaidMindmapEnvelope(code) {
  return {
    feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
    board: { align: 2 },
    nodes: [
      {
        syntax: {
          code: String(code ?? '').replace(/\r\n?/g, '\n'),
          syntax_type: MERMAID_SYNTAX_TYPE,
          diagram_type: 0,
          style_type: 1
        }
      }
    ]
  };
}

function buildBoardBlockPayload(boardMeta = {}) {
  const board = pickBoardMeta(boardMeta || {});
  if (board.align == null) board.align = 2;
  return {
    block_type: BOARD_BLOCK_TYPE,
    board
  };
}

function parseFeishuWhiteboardBlocks(content, options = {}) {
  const { mermaidMindmap = true } = options;
  const lines = String(content || '').split('\n');
  const out = [];
  const blocks = [];
  let seq = 0;
  let i = 0;

  while (i < lines.length) {
    const rawLine = String(lines[i]);
    const line = rawLine.trim();
    const isJsonFence = JSON_FENCE_OPEN_RE.test(line);
    const isMermaidFence = mermaidMindmap && MERMAID_FENCE_OPEN_RE.test(line);
    if (!isJsonFence && !isMermaidFence) {
      out.push(lines[i]);
      i++;
      continue;
    }

    const indent = (rawLine.match(/^[ \t]*/) || [''])[0];
    i++;
    const bodyLines = [];
    while (i < lines.length && !FENCE_CLOSE_RE.test(String(lines[i]).trim())) {
      bodyLines.push(lines[i]);
      i++;
    }
    if (i < lines.length) i++;

    const body = bodyLines.join('\n');
    let envelope = null;
    let kind = '';

    if (isJsonFence) {
      try {
        const parsed = JSON.parse(body);
        if (isFeishuWhiteboardPayload(parsed)) {
          envelope = parsed;
          kind = 'json';
        }
      } catch {
        envelope = null;
      }
    } else if (isMermaidMindmapCode(body)) {
      envelope = buildMermaidMindmapEnvelope(body);
      kind = 'mermaid';
    }

    if (envelope) {
      const marker = `${WHITEBOARD_MARKER_PREFIX}${seq++}`;
      blocks.push({ marker, envelope, kind });
      out.push(`${indent}${marker}`);
    } else {
      out.push(rawLine);
      for (const bodyLine of bodyLines) out.push(bodyLine);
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
  const rawNodes = all.filter((n) => !n.syntax?.code && (!n.id || !excluded.has(n.id)));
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
  MERMAID_SYNTAX_TYPE,
  isFeishuWhiteboardPayload,
  pickBoardMeta,
  buildWhiteboardEnvelope,
  formatWhiteboardMarkdown,
  isMermaidMindmapCode,
  sanitizeMindmapLabel,
  whiteboardNodesToMermaidMindmap,
  formatMermaidMindmapMarkdown,
  buildMermaidMindmapEnvelope,
  buildBoardBlockPayload,
  parseFeishuWhiteboardBlocks,
  collectSyntaxSubtreeIds,
  buildImportPlan,
  deepCleanNodeForImport,
  sortNodesForImport,
  prepareNodesForImport
};
