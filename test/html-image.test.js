const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractHtmlImgAttrs,
  extractImageFromMatch,
  replaceImagesWithPlaceholders,
  parseImageReferences,
  parseSpecialQuoteBlocks
} = require('../publish-to-feishu.js');

// ============ extractHtmlImgAttrs ============

test('extractHtmlImgAttrs parses src and width from double-quoted tag', () => {
  const attrs = extractHtmlImgAttrs('<img src="assets/foo.jpg" title="" alt="" width="525">');
  assert.equal(attrs.src, 'assets/foo.jpg');
  assert.equal(attrs.width, 525);
});

test('extractHtmlImgAttrs parses src from single-quoted tag', () => {
  const attrs = extractHtmlImgAttrs("<img src='assets/bar.png' width='300'>");
  assert.equal(attrs.src, 'assets/bar.png');
  assert.equal(attrs.width, 300);
});

test('extractHtmlImgAttrs handles width before src (any attribute order)', () => {
  const attrs = extractHtmlImgAttrs('<img width="525" title="" src="assets/x.jpg" alt="">');
  assert.equal(attrs.src, 'assets/x.jpg');
  assert.equal(attrs.width, 525);
});

test('extractHtmlImgAttrs returns width=0 when width absent', () => {
  const attrs = extractHtmlImgAttrs('<img src="assets/no-width.png" alt="">');
  assert.equal(attrs.src, 'assets/no-width.png');
  assert.equal(attrs.width, 0);
});

test('extractHtmlImgAttrs handles self-closing tag', () => {
  const attrs = extractHtmlImgAttrs('<img src="assets/self.webp" width="400" />');
  assert.equal(attrs.src, 'assets/self.webp');
  assert.equal(attrs.width, 400);
});

test('extractHtmlImgAttrs handles multi-line tag', () => {
  const tag = '<img src="assets/multi.jpg"\n  title=""\n  alt=""\n  width="600">';
  const attrs = extractHtmlImgAttrs(tag);
  assert.equal(attrs.src, 'assets/multi.jpg');
  assert.equal(attrs.width, 600);
});

test('extractHtmlImgAttrs returns empty src when no src attr', () => {
  const attrs = extractHtmlImgAttrs('<img width="100">');
  assert.equal(attrs.src, '');
  assert.equal(attrs.width, 100);
});

// ============ extractImageFromMatch ============

test('extractImageFromMatch extracts HTML img file and width', () => {
  const match = '<img src="assets/a.jpg" width="525">'.match(/<img\b[^>]*>/i);
  const info = extractImageFromMatch(match);
  assert.equal(info.file, 'assets/a.jpg');
  assert.equal(info.width, 525);
});

test('extractImageFromMatch extracts markdown img file with width=0', () => {
  const match = '![alt](assets/b.png)'.match(/!\[[^\]]*\]\(([^)]+)\)/);
  const info = extractImageFromMatch(match);
  assert.equal(info.file, 'assets/b.png');
  assert.equal(info.width, 0);
});

// ============ replaceImagesWithPlaceholders ============

test('replaceImagesWithPlaceholders detects HTML img and extracts width', () => {
  const md = 'Before\n\n<img src="assets/foo.jpg" title="" alt="" width="525">\n\nAfter';
  const { imageRefs, placeholders, content } = replaceImagesWithPlaceholders(md);
  assert.equal(imageRefs.length, 1);
  assert.equal(imageRefs[0].file, 'assets/foo.jpg');
  assert.equal(imageRefs[0].width, 525);
  assert.equal(imageRefs[0].token, 'FEISHU_IMAGE_TOKEN_0');
  assert.deepEqual(placeholders, ['FEISHU_IMAGE_TOKEN_0']);
  assert.ok(content.includes('FEISHU_IMAGE_TOKEN_0'));
  assert.ok(!content.includes('<img'));
});

test('replaceImagesWithPlaceholders detects HTML img without width', () => {
  const md = '<img src="assets/bar.png" alt="">';
  const { imageRefs } = replaceImagesWithPlaceholders(md);
  assert.equal(imageRefs.length, 1);
  assert.equal(imageRefs[0].file, 'assets/bar.png');
  assert.equal(imageRefs[0].width, 0);
});

test('replaceImagesWithPlaceholders handles mixed markdown + HTML images', () => {
  const md = '![](assets/md.png)\n\n<img src="assets/html.jpg" width="400">';
  const { imageRefs } = replaceImagesWithPlaceholders(md);
  assert.equal(imageRefs.length, 2);
  assert.equal(imageRefs[0].file, 'assets/md.png');
  assert.equal(imageRefs[0].width, 0);
  assert.equal(imageRefs[1].file, 'assets/html.jpg');
  assert.equal(imageRefs[1].width, 400);
});

test('replaceImagesWithPlaceholders leaves non-img HTML img-less content unchanged', () => {
  const md = 'No images here.\n\nJust text.';
  const { imageRefs, content } = replaceImagesWithPlaceholders(md);
  assert.equal(imageRefs.length, 0);
  assert.equal(content, md);
});

// ============ parseImageReferences ============

test('parseImageReferences detects HTML img refs with width', () => {
  const refs = parseImageReferences('text\n<img src="assets/x.jpg" width="525">\nmore text');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].file, 'assets/x.jpg');
  assert.equal(refs[0].width, 525);
});

test('parseImageReferences detects obsidian, markdown, and HTML img together', () => {
  const md = '![[a.png]] ![](b.jpg) <img src="c.gif" width="100">';
  const refs = parseImageReferences(md);
  assert.equal(refs.length, 3);
  assert.equal(refs[0].file, 'a.png');
  assert.equal(refs[1].file, 'b.jpg');
  assert.equal(refs[2].file, 'c.gif');
  assert.equal(refs[2].width, 100);
});

// ============ parseSpecialQuoteBlocks (HTML img inside quote) ============

test('parseSpecialQuoteBlocks extracts HTML img inside quote with list', () => {
  const md = '> - item one\n> <img src="assets/q.jpg" width="500">';
  const { content, blocks } = parseSpecialQuoteBlocks(md);
  assert.equal(blocks.length, 1);
  const imgs = blocks[0].items.filter((i) => i.type === 'image');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].file, 'assets/q.jpg');
  assert.equal(imgs[0].width, 500);
  assert.ok(content.includes('FEISHU_SPECIAL_QUOTE_BLOCK_'));
});
