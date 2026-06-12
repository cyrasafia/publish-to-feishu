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

test('buildImportPlan splits syntax subtree from raw nodes on real export fixture', () => {
  const fixture = path.join(__dirname, '../sample/roundtrip-test-v2/doc2-export.md');
  if (!fs.existsSync(fixture)) return;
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
