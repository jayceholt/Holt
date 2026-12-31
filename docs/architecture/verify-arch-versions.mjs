import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script, runInNewContext } from 'node:vm';

const graph = new URL('./Holt-系统迭代总架构图.html', import.meta.url);
const expected = {
  'v1.0': [6, 8, 6], 'v2.0': [7, 7, 6], 'v3.0': [9, 5, 6],
  'v4.0': [10, 4, 6], 'v5.0': [11, 3, 6], 'v6.0': [13, 3, 4],
  'v7.0': [15, 1, 4], 'v7.1': [16, 0, 4], 'v8.0': [16, 0, 4],
  'v9.0': [17, 0, 3],
};
const ids = Object.keys(expected);
const nodeIds = 'contracts store ctx web feishu trigger control ingress orch inbox route cmd card task evt apr mb llm eval gateway'.split(' ').sort();
function digest(bytes) {
  const hash = createHash('sha256');
  let start = 0;
  for (let i; (i = bytes.indexOf('\r\n', start)) !== -1;) {
    hash.update(bytes.subarray(start, i));
    start = i + 1;
  }
  return hash.update(bytes.subarray(start)).digest('hex');
}

function checkSvg(html) {
  const roots = /<\/?svg(?=[\s/>]|$)/gi;
  let root = roots.exec(html);
  assert.ok(root, 'SVG missing');
  do {
    roots.lastIndex = checkRoot(html, root.index);
  } while ((root = roots.exec(html)));
}
function checkRoot(svg, start) {
  const stack = [];
  let marker = false;
  const token = /([^<]+)|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  token.lastIndex = start;
  do {
    const match = token.exec(svg);
    assert.ok(match, 'SVG malformed markup at ' + start);
    const [raw, text, close, name, attrs, empty] = match;
    assert.doesNotMatch(raw, /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/, 'SVG unescaped &');
    if (text) continue;
    if (close) {
      assert.equal(stack.pop(), close, 'SVG mismatched closing tag ' + close);
      continue;
    }
    const attributes = [...attrs.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
    assert.equal(new Set(attributes.map(a => a[1])).size, attributes.length, 'SVG duplicate attribute');
    if (!stack.length) {
      assert.equal(name, 'svg', 'SVG root');
      const viewBox = attributes.find(a => a[1] === 'viewBox');
      const box = (viewBox?.[2] ?? viewBox?.[3])?.trim().split(/\s*,\s*|\s+/);
      assert.ok(box?.length === 4 && box.every(n => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(n)
        && Number.isFinite(+n)) && +box[2] > 0 && +box[3] > 0, 'SVG invalid viewBox');
    }
    if (name === 'marker' && stack.at(-1) === 'defs' && !empty) marker = true;
    if (!empty) stack.push(name);
  } while (stack.length);
  assert.ok(marker, 'SVG incomplete defs/marker');
  return token.lastIndex;
}

export function verifyArchGraph(htmlPath = graph, { mirror } = {}) {
  const bytes = readFileSync(htmlPath);
  if (mirror !== undefined) assert.equal(digest(bytes), digest(readFileSync(mirror)), 'Mirror SHA-256 mismatch');
  const html = bytes.toString(), scripts = [];
  const token = /<!--|<script(?=[\s/>]|$)/gi, end = /<\/script\s*>/gi;
  const attr = /\s+([^\s"'=<>/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>]+))?/y;
  const finish = /\s*\/?>/y;
  let markup = '', offset = 0, match;
  while ((match = token.exec(html))) {
    markup += html.slice(offset, match.index);
    if (match[0] === '<!--') {
      const close = html.indexOf('-->', token.lastIndex);
      offset = token.lastIndex = close === -1 ? html.length : close + 3;
      continue;
    }
    attr.lastIndex = finish.lastIndex = token.lastIndex;
    let external = false;
    while ((match = attr.exec(html))) {
      if (match[1].toLowerCase() === 'src') external = true;
      finish.lastIndex = attr.lastIndex;
    }
    assert.ok(finish.exec(html), 'Malformed script opening tag');
    end.lastIndex = finish.lastIndex;
    assert.ok((match = end.exec(html)), 'Unclosed script');
    offset = token.lastIndex = end.lastIndex;
    if (!external) {
      const body = html.slice(finish.lastIndex, match.index);
      new Script(body, { filename: 'inline-' + scripts.length + '.js' });
      scripts.push(body);
    }
  }
  checkSvg(markup + html.slice(offset));
  const js = scripts.join('\n');
  const data = ['VERSIONS', 'NODES'].map(name => {
    const block = js.match(new RegExp('^([ \\t]*)const ' + name + ' = \\[[\\s\\S]*?^\\1\\];', 'm'));
    assert.ok(block, 'Missing ' + name);
    return block[0];
  });
  const resolver = js.match(/^([ \t]*)function resolveNodeAtVersion\b[\s\S]*?^\1}/m);
  assert.ok(resolver, 'Missing resolveNodeAtVersion');
  // Each call starts fresh. Only switches within a sequence share the graph's mutable state.
  function replay(sequence) {
    const indices = sequence.map(id => ids.indexOf(id));
    assert.ok(!indices.includes(-1), 'Unknown version');
    const source = [...data, resolver[0],
      'JSON.stringify({ versions: VERSIONS.map(v => [v.id, v.isLatestPR ?? false]),',
      'frames: ' + JSON.stringify(indices) + '.map(i => NODES.map(n => {',
      'const {id, status, tag, isNew, isUpdated, subs, meta, role, points, schema} = resolveNodeAtVersion(n, i);',
      'return {id, status, tag, isNew, isUpdated, subs, meta, role, points, schema}; })) })',
    ].join('\n');
    const { versions, frames } = JSON.parse(runInNewContext(source, Object.create(null), {
      timeout: 1000, contextCodeGeneration: { strings: false, wasm: false },
    }));
    assert.deepEqual(versions, ids.map(id => [id, id === 'v9.0']), 'Version history or isLatestPR');
    return frames;
  }
  const snapshots = {};
  for (const id of ids) {
    const [nodes] = replay([id]);
    assert.deepEqual(nodes.map(n => n.id).sort(), nodeIds, id + ' node IDs');
    const counts = ['done', 'designed', 'planned'].map(s => nodes.filter(n => n.status === s).length);
    assert.deepEqual(counts, expected[id], id + ' done/designed/planned');
    if (ids.indexOf(id) >= 6) assert.equal(nodes.find(n => n.id === 'llm')?.status,
      id === 'v7.0' ? 'designed' : 'done', id + ' llm');
    assert.equal(nodes.find(n => n.id === 'trigger')?.status,
      id === 'v9.0' ? 'done' : 'planned', id + ' trigger');
    snapshots[id] = { counts, nodes };
  }
  for (const a of ids) for (const b of ids) {
    if (a === b) continue;
    const route = [a, b, a];
    assert.deepEqual(replay(route), route.map(id => snapshots[id].nodes), 'P-21 ' + route.join(' → '));
  }
  return { snapshots, replay };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const path = args[0] === '--mirror' ? undefined : args.shift();
  assert.ok(!args.length || (args.length === 2 && args[0] === '--mirror' && args[1]),
    'Usage: node verify-arch-versions.mjs [html] [--mirror path]');
  const { snapshots } = verifyArchGraph(path, { mirror: args[1] });
  for (const [id, { counts }] of Object.entries(snapshots)) console.log(id, counts.join(' / '));
  console.log('OK: SVG, JS, 10 versions, P-21' + (args.length ? ', mirror SHA-256' : ''));
}
