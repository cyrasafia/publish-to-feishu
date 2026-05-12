const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isExportOutputDirectoryTarget } = require('../publish-to-feishu.js');

test('existing directory => directory target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2f-exp-'));
  assert.equal(isExportOutputDirectoryTarget(path.resolve(dir), dir), true);
  fs.rmSync(dir, { recursive: true });
});

test('existing file => file target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2f-exp-'));
  const file = path.join(dir, 'x.md');
  fs.writeFileSync(file, 'x');
  assert.equal(isExportOutputDirectoryTarget(path.resolve(file), file), false);
  fs.rmSync(dir, { recursive: true });
});

test('nonexistent path ending with .md => file target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2f-exp-'));
  const file = path.join(dir, 'new.md');
  assert.equal(isExportOutputDirectoryTarget(path.resolve(file), file), false);
  fs.rmSync(dir, { recursive: true });
});

test('nonexistent path without .md => directory target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2f-exp-'));
  const outDir = path.join(dir, 'exports');
  assert.equal(isExportOutputDirectoryTarget(path.resolve(outDir), outDir), true);
  fs.rmSync(dir, { recursive: true });
});

test('trailing slash on new path => directory target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2f-exp-'));
  const raw = path.join(dir, 'out') + path.sep;
  assert.equal(isExportOutputDirectoryTarget(path.resolve(raw), raw), true);
  fs.rmSync(dir, { recursive: true });
});
