import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchGraph } from './verify-arch-versions.mjs';

const graph = new URL('./Holt-系统迭代总架构图.html', import.meta.url);
const html = readFileSync(graph, 'utf8');

function temporaryGraph(t, content) {
  const dir = mkdtempSync(new URL('./verify-tmp-', import.meta.url));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = dir + '/graph.html';
  writeFileSync(path, content);
  return path;
}

test('真实母图的十个独立历史快照', () => {
  const { snapshots } = verifyArchGraph(graph);
  const rows = Object.entries(snapshots).map(([id, { nodes }]) => [
    id, ...['done', 'designed', 'planned'].map(status => nodes.filter(n => n.status === status).length),
  ]);
  assert.deepEqual(rows, [
    ['v1.0', 6, 8, 6],
    ['v2.0', 7, 7, 6],
    ['v3.0', 9, 5, 6],
    ['v4.0', 10, 4, 6],
    ['v5.0', 11, 3, 6],
    ['v6.0', 13, 3, 4],
    ['v7.0', 15, 1, 4],
    ['v7.1', 16, 0, 4],
    ['v8.0', 16, 0, 4],
    ['v9.0', 17, 0, 3],
  ]);
});

test('P-21 往返时每个节点的 status 和 tag 与独立快照一致', () => {
  const { snapshots, replay } = verifyArchGraph(graph);
  const route = ['v8.0', 'v1.0', 'v7.0', 'v8.0'];
  const frames = replay(route);
  const latest = snapshots['v9.0'].nodes;
  assert.deepEqual(latest.filter(n => n.isNew).map(n => n.id), ['trigger']);
  assert.deepEqual(latest.filter(n => n.isUpdated).map(n => n.id).sort(),
    ['cmd', 'contracts', 'control', 'inbox', 'ingress', 'store']);
  const trigger = id => snapshots[id].nodes.find(n => n.id === 'trigger');
  assert.match(trigger('v8.0').meta, /未实现/);
  assert.match(trigger('v9.0').schema, /TriggerScheduler/);
  assert.deepEqual(frames[0], frames[3]);
  assert.deepEqual(frames, route.map(id => snapshots[id].nodes));
});

test('ForegroundLlm 从 v7.0 的 designed 转为 v7.1 和 v8.0 的 done', () => {
  const { snapshots } = verifyArchGraph(graph);
  const llm = id => snapshots[id].nodes.find(n => n.id === 'llm').status;
  assert.equal(llm('v7.0'), 'designed');
  assert.equal(llm('v7.1'), 'done');
  assert.equal(llm('v8.0'), 'done');
  assert.deepEqual(snapshots['v8.0'].counts, [16, 0, 4]);
});

test('额外内联脚本有语法错误时失败', t => {
  const path = temporaryGraph(t, html + '<script>const broken = ;</script>');
  assert.throws(() => verifyArchGraph(path), SyntaxError);
});

test('仅真实 src 属性可跳过脚本语法检查，忽略注释中的脚本', t => {
  for (const attrs of ['title="no src=needed"', "title='> src=x'", 'data-src="x" defer']) {
    const path = temporaryGraph(t, html + `<script ${attrs}>const broken = ;</script>`);
    assert.throws(() => verifyArchGraph(path), SyntaxError);
  }
  verifyArchGraph(temporaryGraph(t, html + '<!-- <script>const = ;</script> -->' +
    '<script title="a > b" defer SRC = x>const = ;</script>'));
});

test('拒绝未闭合的内联和外部脚本，且注释剥离不跨越脚本字符串', t => {
  for (const tail of ['<script>', '<script src="x">', '<script title=">', '<script']) {
    assert.throws(() => verifyArchGraph(temporaryGraph(t, html + tail)), /script/i);
  }
  verifyArchGraph(temporaryGraph(t, html + '<script>const a = "<!--";</script><script>const b = "-->";</script>'));
  assert.throws(() => verifyArchGraph(temporaryGraph(t,
    html + '<script>const a = "<!--";</script><script>const broken = ; const b = "-->";</script>')), SyntaxError);
});

test('逐个验证 SVG 根、属性及 defs 内的 marker', t => {
  const valid = '<svg viewBox="0 0 1 1"><defs><marker></marker></defs></svg>';
  verifyArchGraph(temporaryGraph(t, html + '<!-- </svg> -->' + valid));
  for (const damaged of [
    html.replace(/<svg\b[\s\S]*?<\/svg>/, '<!-- $& -->'),
    html + '</svg>', html + '<svg', html + '<svg viewBox="0 0 1 1">',
    html + valid.replace('1 1', '0 1'),
    html + valid.replace('<defs>', '<defs id="x" id="y">'),
    html + valid.replace('<svg ', '<svg class="a" class="b" '),
    html + valid.replace('<marker></marker>', '<!-- <marker></marker> -->'),
    html + valid.replace('<defs>', '').replace('</defs>', ''),
  ]) assert.throws(() => verifyArchGraph(temporaryGraph(t, damaged)), /SVG/);
});

test('镜像保留非法 UTF-8 字节与孤立 CR 的差异', t => {
  const withByte = byte => temporaryGraph(t, Buffer.concat([Buffer.from(html), Buffer.from([byte])]));
  for (const [a, b] of [[0xff, 0xfe], [13, 10]]) {
    const path = withByte(a), mirror = withByte(b);
    assert.throws(() => verifyArchGraph(path, { mirror }), /SHA-256/);
  }
});

test('节点数量和状态计数不变时仍拒绝替换或重复的固定 ID', t => {
  for (const id of ['unknown', 'store']) {
    const path = temporaryGraph(t, html.replace('id: "contracts"', `id: "${id}"`));
    assert.throws(() => verifyArchGraph(path), /node IDs/);
  }
});

test('P-21 逐一注入仅在指定往返第三帧出现的 status 或 tag 残留', t => {
  const path = temporaryGraph(t, html);
  const ids = ['v1.0', 'v2.0', 'v3.0', 'v4.0', 'v5.0', 'v6.0', 'v7.0', 'v7.1', 'v8.0', 'v9.0'];
  let checked = 0;
  for (const [a, from] of ids.entries()) for (const [b, to] of ids.entries()) {
    if (a === b) continue;
    const field = a < b ? 'status' : 'tag';
    writeFileSync(path, html.replace('const isNew =', [
      '(n.history ??= []).push(verIdx);',
      `if (n.id === "store" && n.history.join() === "${a},${b},${a}") ${field} = "stale";`,
      'const isNew =',
    ].join('\n')));
    assert.throws(() => verifyArchGraph(path), err => err.message.includes(`P-21 ${from} → ${to} → ${from}`));
    checked++;
  }
  assert.equal(checked, 90);
});

test('拒绝缺失、非法 viewBox、未闭合或结构损坏的 SVG', t => {
  for (const damaged of [
    html.replace(/<svg viewBox="[^"]+"/, '<svg'),
    html.replace(/<svg viewBox="[^"]+"/, '<svg viewBox="0 0 -1 10"'),
    html.replace('</svg>', ''),
    html.replace('</marker>', '</g>'),
    html.replace('<defs>', '<defs>1 < 2'),
    html.replace('<defs>', '<defs>A & B'),
  ]) {
    const path = temporaryGraph(t, damaged);
    assert.throws(() => verifyArchGraph(path), /SVG/);
  }
});

test('SHA-256 忽略换行差异，单字节变化即失败', t => {
  const bytes = Buffer.from(html.replace(/\r?\n/g, '\r\n'));
  const mirror = temporaryGraph(t, bytes);
  const path = temporaryGraph(t, html.replace(/\r\n/g, '\n'));
  verifyArchGraph(graph, { mirror: graph });
  verifyArchGraph(path, { mirror });
  bytes[0] ^= 1;
  writeFileSync(mirror, bytes);
  assert.throws(() => verifyArchGraph(path, { mirror }), /SHA-256/);
});

test('历史版本缺失或重复标记最新 PR 时失败', t => {
  for (const damaged of [
    html.replace('id: "v1.0"', 'id: "v0.0"'),
    html.replace('id: "v1.0"', 'id: "v1.0", isLatestPR: true'),
  ]) {
    const path = temporaryGraph(t, damaged);
    assert.throws(() => verifyArchGraph(path), /Version history/);
  }
});

test('P-21 即使计数不变也能发现回退后残留的 tag', t => {
  const damaged = html.replace('const isNew =', [
    'if (verIdx === 0) n.visitedFirst = true;',
    'if (verIdx === 8 && n.visitedFirst) tag = "stale";',
    'const isNew =',
  ].join('\n'));
  assert.throws(() => verifyArchGraph(temporaryGraph(t, damaged)), /P-21/);
});
