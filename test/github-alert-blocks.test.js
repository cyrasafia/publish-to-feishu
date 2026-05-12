const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseGitHubAlertBlocks,
  mapFeishuCalloutToAlertKind,
  formatGitHubAlertExportMarkdown,
  renderDocBlocksToMarkdown
} = require('../publish-to-feishu.js');

test('parseGitHubAlertBlocks extracts NOTE and body', () => {
  const md = `Intro\n\n> [!NOTE]\n> Line one\n> Line two\n\nAfter`;
  const { content, blocks } = parseGitHubAlertBlocks(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'NOTE');
  assert.equal(blocks[0].title, '');
  assert.equal(blocks[0].innerMarkdown, 'Line one\nLine two');
  assert.match(content, /FEISHU_GITHUB_ALERT_BLOCK_0/);
  assert.ok(!content.includes('> [!NOTE]'));
});

test('parseGitHubAlertBlocks supports title on first line', () => {
  const md = '> [!tip] My title\n> body';
  const { blocks } = parseGitHubAlertBlocks(md);
  assert.equal(blocks[0].kind, 'TIP');
  assert.equal(blocks[0].title, 'My title');
  assert.equal(blocks[0].innerMarkdown, '**My title**\n\nbody');
});

test('parseGitHubAlertBlocks runs before special-quote semantics: alert with inner list', () => {
  const md = '> [!WARNING]\n> - a\n> - b';
  const { blocks, content } = parseGitHubAlertBlocks(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'WARNING');
  assert.ok(content.includes('FEISHU_GITHUB_ALERT_BLOCK_'));
  assert.equal(blocks[0].innerMarkdown, '- a\n- b');
});

test('parseGitHubAlertBlocks leaves non-alert quotes unchanged', () => {
  const md = '> plain quote\n> second';
  const { content, blocks } = parseGitHubAlertBlocks(md);
  assert.equal(blocks.length, 0);
  assert.ok(content.includes('> plain quote'));
});

test('mapFeishuCalloutToAlertKind maps published NOTE color', () => {
  assert.equal(mapFeishuCalloutToAlertKind({ background_color: 5 }), 'NOTE');
  assert.equal(mapFeishuCalloutToAlertKind({ background_color: 1 }), 'CAUTION');
  assert.equal(mapFeishuCalloutToAlertKind({}), 'NOTE');
});

test('formatGitHubAlertExportMarkdown restores title line', () => {
  const out = formatGitHubAlertExportMarkdown('NOTE', '**Hello**\n\nWorld');
  assert.ok(out.startsWith('> [!NOTE] Hello'));
  assert.match(out, /^> \[!NOTE\] Hello\n> World$/m);
});

test('renderDocBlocksToMarkdown exports callout as GitHub alert', () => {
  const docId = 'doc_root';
  const calloutId = 'blk_callout';
  const textId = 'blk_text';
  const blocks = [
    { block_id: docId, children: [calloutId] },
    {
      block_id: calloutId,
      block_type: 19,
      parent_id: docId,
      children: [textId],
      callout: { background_color: 5, border_color: 5, text_color: 5 }
    },
    {
      block_id: textId,
      block_type: 2,
      parent_id: calloutId,
      children: [],
      text: { elements: [{ text_run: { content: 'Inside' } }] }
    }
  ];
  const md = renderDocBlocksToMarkdown(docId, blocks, new Map());
  assert.ok(md.includes('> [!NOTE]'));
  assert.ok(md.includes('> Inside'));
});
