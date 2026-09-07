const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const path = require('path');

const {
  isFeishuWhiteboardPayload,
  buildWhiteboardEnvelope,
  formatWhiteboardMarkdown,
  parseFeishuWhiteboardBlocks,
  prepareNodesForImport,
  pickBoardMeta,
  buildImportPlan,
  collectSyntaxSubtreeIds,
  isMermaidMindmapCode,
  sanitizeMindmapLabel,
  whiteboardNodesToMermaidMindmap,
  formatMermaidMindmapMarkdown,
  buildMermaidMindmapEnvelope,
  WHITEBOARD_SCHEMA_VERSION
} = require('../feishu-whiteboard.js');

const {
  renderDocBlocksToMarkdown,
  buildWhiteboardEnvelope: buildEnvelopeFromPublish,
  formatWhiteboardMarkdown: formatFromPublish
} = require('../publish-to-feishu.js');

test('isFeishuWhiteboardPayload accepts valid envelope', () => {
  assert.equal(isFeishuWhiteboardPayload({
    feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
    board: { align: 2 },
    nodes: []
  }), true);
});

test('isFeishuWhiteboardPayload rejects plain JSON', () => {
  assert.equal(isFeishuWhiteboardPayload({ foo: 1 }), false);
  assert.equal(isFeishuWhiteboardPayload({
    feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
    nodes: 'not-array'
  }), false);
});

test('buildWhiteboardEnvelope defaults align to 2', () => {
  const env = buildWhiteboardEnvelope({}, [{ id: 'n1', type: 'text_shape' }]);
  assert.equal(env.feishu_whiteboard, WHITEBOARD_SCHEMA_VERSION);
  assert.equal(env.board.align, 2);
  assert.equal(env.nodes.length, 1);
});

test('pickBoardMeta copies layout fields only', () => {
  assert.deepEqual(pickBoardMeta({ align: 1, width: 400, height: 300, token: 'abc' }), {
    align: 1,
    width: 400,
    height: 300
  });
});

test('formatWhiteboardMarkdown wraps JSON fence', () => {
  const md = formatWhiteboardMarkdown(buildWhiteboardEnvelope({ align: 2 }, []));
  assert.match(md, /^```json\n/);
  assert.match(md, /"feishu_whiteboard": "1.0"/);
  assert.match(md, /\n```$/);
});

test('parseFeishuWhiteboardBlocks extracts schema json only', () => {
  const md = [
    'Before',
    '```json',
    JSON.stringify({
      feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
      board: { align: 2 },
      nodes: [{ id: 'a', type: 'text_shape' }]
    }, null, 2),
    '```',
    '```json',
    '{"name":"plain"}',
    '```',
    'After'
  ].join('\n');

  const { content, blocks } = parseFeishuWhiteboardBlocks(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].envelope.nodes.length, 1);
  assert.match(content, /FEISHU_WHITEBOARD_BLOCK_0/);
  assert.ok(content.includes('```json'));
  assert.ok(content.includes('"name"'));
  assert.ok(content.includes('After'));
});

test('parseFeishuWhiteboardBlocks handles multiple whiteboards', () => {
  const mk = () => JSON.stringify({
    feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION,
    board: {},
    nodes: []
  });
  const md = `\`\`\`json\n${mk()}\n\`\`\`\n\n\`\`\`json\n${mk()}\n\`\`\``;
  const { blocks } = parseFeishuWhiteboardBlocks(md);
  assert.equal(blocks.length, 2);
});

test('prepareNodesForImport strips read-only fields', () => {
  const out = prepareNodesForImport([
    {
      id: '1',
      type: 'text_shape',
      locked: true,
      children: ['x'],
      syntax: { code: 'x' },
      text: { text: 'hi' }
    },
    { id: '2' }
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, '1');
  assert.equal(out[0].locked, undefined);
  assert.equal(out[0].children, undefined);
  assert.equal(out[0].syntax, undefined);
  assert.equal(out[0].text.text, 'hi');
});

test('buildImportPlan splits syntax subtree from raw nodes on real export fixture', { skip: !fs.existsSync(path.join(__dirname, '../sample/roundtrip-test-v2/doc2-export.md')) && '缺少 fixture doc2-export.md' }, () => {
  const fixture = path.join(__dirname, '../sample/roundtrip-test-v2/doc2-export.md');
  const env = JSON.parse(fs.readFileSync(fixture, 'utf8').match(/```json\s*([\s\S]*?)\s*```/)[1]);
  const plan = buildImportPlan(env.nodes);
  assert.equal(plan.syntaxImports.length, 1);
  assert.match(plan.syntaxImports[0].code, /^mindmap/);
  assert.equal(plan.syntaxImports[0].syntaxType, 2);
  assert.ok(plan.excludedIds.length >= 16);
  assert.ok(plan.rawNodes.length < env.nodes.length);
  assert.ok(plan.rawNodes.every((n) => !n.syntax));
  assert.ok(plan.rawNodes.every((n) => !String(n.id || '').startsWith('z3:')));
});

test('collectSyntaxSubtreeIds includes syntax section children', () => {
  const nodes = [
    { id: 't1', type: 'section', syntax: { code: 'mindmap\n  root' }, children: ['z3:1', 'z3:2'] },
    { id: 'z3:1', type: 'mind_map', mind_map_node: { children: ['z3:3'] } },
    { id: 'z3:2', type: 'mind_map' },
    { id: 'z3:3', type: 'mind_map' },
    { id: 'o1', type: 'composite_shape' }
  ];
  const excluded = collectSyntaxSubtreeIds(nodes);
  assert.ok(excluded.has('t1'));
  assert.ok(excluded.has('z3:1'));
  assert.ok(excluded.has('z3:3'));
  assert.ok(!excluded.has('o1'));
});

test('renderDocBlocksToMarkdown emits whiteboard JSON for board blocks', () => {
  const token = 'Ru8nwrWFOhEmaFbEU2VbPRsHcxb';
  const envelope = buildEnvelopeFromPublish({ align: 2, width: 800 }, [
    { id: 'n1', type: 'text_shape', syntax: { code: 'flowchart TD\nA-->B', syntax_type: 2 } }
  ]);
  const snippet = formatFromPublish(envelope);
  const whiteboardMap = new Map([[token, snippet]]);

  const docId = 'doc1';
  const blocks = [
    { block_id: docId, block_type: 1, children: ['b1'] },
    {
      block_id: 'b1',
      block_type: 43,
      board: { token, align: 2, width: 800 },
      parent_id: docId
    }
  ];

  const md = renderDocBlocksToMarkdown(docId, blocks, new Map(), whiteboardMap);
  assert.match(md, /```json/);
  assert.match(md, /"feishu_whiteboard": "1.0"/);
  assert.match(md, /flowchart TD/);
});

// ============ Mermaid 脑图双向同步 ============

test('isMermaidMindmapCode detects mindmap keyword only', () => {
  assert.equal(isMermaidMindmapCode('mindmap\n  root((r))'), true);
  assert.equal(isMermaidMindmapCode('\n\n  mindmap\n  root((r))'), true);
  assert.equal(isMermaidMindmapCode('MINDMAP\n  root((r))'), false);
  assert.equal(isMermaidMindmapCode('flowchart TD\nA-->B'), false);
  assert.equal(isMermaidMindmapCode(''), false);
});

test('sanitizeMindmapLabel escapes shape delimiters and newlines', () => {
  assert.equal(sanitizeMindmapLabel('普通文本'), '普通文本');
  assert.equal(sanitizeMindmapLabel('第一行\n第二行'), '第一行<br/>第二行');
  assert.equal(sanitizeMindmapLabel('a(b)[c]{d}<e>'), 'a（b）［c］｛d｝＜e＞');
  assert.equal(sanitizeMindmapLabel('  \n  '), '-');
});

test('sanitizeMindmapLabel escapes leading comment and class tokens', () => {
  assert.equal(sanitizeMindmapLabel('%%待确认%%'), '％％待确认%%');
  assert.equal(sanitizeMindmapLabel('  :::highlight'), '：：：highlight');
  assert.equal(sanitizeMindmapLabel('50% 折扣'), '50% 折扣');
});

test('whiteboardNodesToMermaidMindmap exports syntax mindmap verbatim when covering all', () => {
  const code = 'mindmap\n  root((mindmap))\n    Origins\n      Long history';
  const nodes = [
    {
      id: 't1',
      type: 'section',
      syntax: { code, syntax_type: 2 },
      children: ['z1', 'z2']
    },
    { id: 'z1', type: 'mind_map', mind_map_node: { parent_id: 't1', type: 'mind_map_round_rect', children: ['z2'] }, text: { text: 'Origins' } },
    { id: 'z2', type: 'mind_map', mind_map_node: { parent_id: 'z1', type: 'mind_map_text' }, text: { text: 'Long history' } }
  ];
  assert.equal(whiteboardNodesToMermaidMindmap(nodes), code);
});

test('whiteboardNodesToMermaidMindmap returns null when syntax mindmap has extra content', () => {
  const nodes = [
    { id: 't1', type: 'section', syntax: { code: 'mindmap\n  root((r))', syntax_type: 2 }, children: ['z1'] },
    { id: 'z1', type: 'mind_map', mind_map_node: { parent_id: 't1', type: 'mind_map_text' }, text: { text: 'a' } },
    { id: 'o1', type: 'composite_shape', text: { text: '额外节点' } }
  ];
  assert.equal(whiteboardNodesToMermaidMindmap(nodes), null);
});

test('whiteboardNodesToMermaidMindmap returns null for syntax flowchart board', () => {
  const nodes = [
    { id: 't1', type: 'section', syntax: { code: 'flowchart TD\nA-->B', syntax_type: 2 }, children: [] }
  ];
  assert.equal(whiteboardNodesToMermaidMindmap(nodes), null);
});

test('whiteboardNodesToMermaidMindmap rebuilds mermaid from pure mind_map tree', () => {
  const nodes = [
    {
      id: 'r',
      type: 'mind_map',
      mind_map: { parent_id: '' },
      mind_map_root: { layout: 'left_right', right_children: ['a', 'b'], left_children: ['c'], type: 'mind_map_round_rect' },
      text: { text: '根节点' }
    },
    {
      id: 'a',
      type: 'mind_map',
      mind_map: { parent_id: 'r' },
      mind_map_node: { parent_id: 'r', type: 'mind_map_round_rect', children: ['a1'] },
      text: { text: '分支A' }
    },
    {
      id: 'a1',
      type: 'mind_map',
      mind_map: { parent_id: 'a' },
      mind_map_node: { parent_id: 'a', type: 'mind_map_text' },
      text: { text: '叶子\n多行' }
    },
    {
      id: 'b',
      type: 'mind_map',
      mind_map: { parent_id: 'r' },
      mind_map_node: { parent_id: 'r', type: 'mind_map_text' },
      text: { text: '分支B' }
    },
    {
      id: 'c',
      type: 'mind_map',
      mind_map: { parent_id: 'r' },
      mind_map_node: { parent_id: 'r', type: 'mind_map_text' },
      text: { text: '左侧分支' }
    }
  ];

  const code = whiteboardNodesToMermaidMindmap(nodes);
  assert.equal(code, [
    'mindmap',
    '  root((根节点))',
    '    (分支A)',
    '      叶子<br/>多行',
    '    分支B',
    '    左侧分支'
  ].join('\n'));
});

test('whiteboardNodesToMermaidMindmap rejects mixed or fragmented boards', () => {
  const root = (id, children) => ({
    id,
    type: 'mind_map',
    mind_map: { parent_id: '' },
    mind_map_root: { right_children: children, type: 'mind_map_round_rect' },
    text: { text: 'r' }
  });
  const leaf = (id, parent) => ({
    id,
    type: 'mind_map',
    mind_map: { parent_id: parent },
    mind_map_node: { parent_id: parent, type: 'mind_map_text' },
    text: { text: id }
  });

  // 混入非 mind_map 节点
  assert.equal(whiteboardNodesToMermaidMindmap([root('r', ['z']), leaf('z', 'r'), { id: 'o1', type: 'sticky_note' }]), null);
  // 两个独立脑图
  assert.equal(whiteboardNodesToMermaidMindmap([root('r1', []), root('r2', [])]), null);
  // 孤立节点（不可达）
  assert.equal(whiteboardNodesToMermaidMindmap([root('r', []), leaf('z', 'missing')]), null);
  // 空画板
  assert.equal(whiteboardNodesToMermaidMindmap([]), null);
});

test('whiteboardNodesToMermaidMindmap survives cyclic and dangling child references', () => {
  const nodes = [
    {
      id: 'r',
      type: 'mind_map',
      mind_map: { parent_id: '' },
      mind_map_root: { right_children: ['a', 'ghost'], type: 'mind_map_round_rect' },
      text: { text: '根' }
    },
    {
      id: 'a',
      type: 'mind_map',
      mind_map: { parent_id: 'r' },
      mind_map_node: { parent_id: 'r', type: 'mind_map_text', children: ['r'] },
      text: { text: 'A' }
    }
  ];

  const code = whiteboardNodesToMermaidMindmap(nodes);
  assert.equal(code, 'mindmap\n  root((根))\n    A');
});

test('parseFeishuWhiteboardBlocks converts mermaid mindmap fences to whiteboard blocks', () => {
  const md = [
    'Before',
    '```mermaid',
    'mindmap',
    '  root((根))',
    '    分支',
    '```',
    '```mermaid',
    'flowchart TD',
    'A-->B',
    '```',
    'After'
  ].join('\n');

  const { content, blocks } = parseFeishuWhiteboardBlocks(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'mermaid');
  assert.match(content, /FEISHU_WHITEBOARD_BLOCK_0/);
  assert.ok(!content.includes('```mermaid\nmindmap'));

  const plan = buildImportPlan(blocks[0].envelope.nodes);
  assert.equal(plan.syntaxImports.length, 1);
  assert.equal(plan.syntaxImports[0].syntaxType, 2);
  assert.match(plan.syntaxImports[0].code, /^mindmap/);
  assert.equal(plan.rawNodes.length, 0);

  // 非 mindmap 的 mermaid 块保持原样
  assert.ok(content.includes('```mermaid'));
  assert.ok(content.includes('flowchart TD'));
  assert.ok(content.includes('After'));
});

test('parseFeishuWhiteboardBlocks keeps indented fence marker in place', () => {
  const md = '- 列表项\n  ```mermaid\n  mindmap\n    root((r))\n  ```';
  const { content, blocks } = parseFeishuWhiteboardBlocks(md);
  assert.equal(blocks.length, 1);
  assert.ok(content.includes('  FEISHU_WHITEBOARD_BLOCK_0'));
});

test('parseFeishuWhiteboardBlocks can skip mermaid conversion via option', () => {
  const md = '```mermaid\nmindmap\n  root((r))\n```';
  const { content, blocks } = parseFeishuWhiteboardBlocks(md, { mermaidMindmap: false });
  assert.equal(blocks.length, 0);
  assert.equal(content, md);
});

test('parseFeishuWhiteboardBlocks still converts json envelopes when mermaid disabled', () => {
  const md = [
    '```json',
    JSON.stringify({ feishu_whiteboard: WHITEBOARD_SCHEMA_VERSION, board: {}, nodes: [] }),
    '```',
    '```mermaid',
    'mindmap',
    '  root((r))',
    '```'
  ].join('\n');
  const { blocks } = parseFeishuWhiteboardBlocks(md, { mermaidMindmap: false });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'json');
});

test('formatMermaidMindmapMarkdown wraps mermaid fence', () => {
  const md = formatMermaidMindmapMarkdown('mindmap\n  root((r))\n');
  assert.equal(md, '```mermaid\nmindmap\n  root((r))\n```');
});

test('buildMermaidMindmapEnvelope builds syntax-only envelope', () => {
  const env = buildMermaidMindmapEnvelope('mindmap\n  root((r))');
  assert.equal(isFeishuWhiteboardPayload(env), true);
  assert.equal(env.board.align, 2);
  assert.equal(env.nodes.length, 1);
  assert.equal(env.nodes[0].syntax.syntax_type, 2);
  const plan = buildImportPlan(env.nodes);
  assert.equal(plan.syntaxImports.length, 1);
  assert.equal(plan.rawNodes.length, 0);
});

test('buildMermaidMindmapEnvelope normalizes CRLF line endings', () => {
  const env = buildMermaidMindmapEnvelope('mindmap\r\n  root((r))\r');
  assert.equal(env.nodes[0].syntax.code, 'mindmap\n  root((r))\n');
});

test('buildImportPlan on doc1 fixture keeps mixed board as raw (no mermaid collapse)', { skip: !fs.existsSync(path.join(__dirname, '../sample/roundtrip-test-v2/doc1-export.md')) && '缺少 fixture doc1-export.md' }, () => {
  const fixture = path.join(__dirname, '../sample/roundtrip-test-v2/doc1-export.md');
  const env = JSON.parse(fs.readFileSync(fixture, 'utf8').match(/```json\s*([\s\S]*?)\s*```/)[1]);
  // doc1 画板 = syntax 脑图 + 独立脑图 + 其他图形，不满足“仅一个脑图”
  assert.equal(whiteboardNodesToMermaidMindmap(env.nodes), null);
});
