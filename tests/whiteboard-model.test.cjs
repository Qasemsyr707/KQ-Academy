/* eslint-disable @typescript-eslint/no-require-imports */
// KQ Classroom Pro whiteboard: the shared model (src/lib/whiteboard-model.ts) used by server and browser.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');

const m = loadTs('../src/lib/whiteboard-model.ts', {});
const el = (id, owner = 'u1', ownerRole = 'student', extra = {}) => ({ id, kind: 'pen', owner, ownerRole, color: '#1c1e21', width: 4, points: [0, 0, 10, 10], z: 1, ...extra });
const op = (seq, type, extra = {}) => ({ seq, pageId: 'p1', actorId: 'u1', clientOpId: `c${seq}`, type, ...extra });

test('new elements are normalised; owner, role and z can never come from the client', () => {
  const out = m.parseNewElement({ id: 'a1', kind: 'rect', color: '#ABCDEF', width: 3.33, points: [1.234, 2, 30, 40], owner: 'someone-else', ownerRole: 'host', z: -5 });
  assert.deepEqual(out, { id: 'a1', kind: 'rect', points: [1.2, 2, 30, 40], color: '#abcdef', width: 3.3 });
  const text = m.parseNewElement({ id: 't1', kind: 'text', color: '#000000', width: 1, points: [5, 5], text: 'مرحبا\u0000 بالعالم\nسطر ثانٍ', size: 36 });
  assert.equal(text.text, 'مرحبا بالعالم\nسطر ثانٍ', 'Arabic and new lines kept, control characters removed');
});

test('malformed or hostile elements are refused', () => {
  const bad = [
    null, [], { id: '../x', kind: 'pen', color: '#000000', width: 2, points: [0, 0] },
    { id: 'a', kind: 'script', color: '#000000', width: 2, points: [0, 0] },
    { id: 'a', kind: 'pen', color: 'red;background:url(x)', width: 2, points: [0, 0] },
    { id: 'a', kind: 'pen', color: '#000000', width: 500, points: [0, 0] },
    { id: 'a', kind: 'pen', color: '#000000', width: 2, points: [0, 'x'] },
    { id: 'a', kind: 'pen', color: '#000000', width: 2, points: [0, 1e9] },
    { id: 'a', kind: 'pen', color: '#000000', width: 2, points: new Array(4002).fill(1) },
    { id: 'a', kind: 'rect', color: '#000000', width: 2, points: [0, 0, 1] },
    { id: 'a', kind: 'text', color: '#000000', width: 1, points: [0, 0], text: '   ', size: 30 },
    { id: 'a', kind: 'text', color: '#000000', width: 1, points: [0, 0], text: 'x', size: 9000 },
  ];
  for (const value of bad) assert.throws(() => m.parseNewElement(value), m.BoardInputError, JSON.stringify(value)?.slice(0, 80));
  assert.throws(() => m.parsePatch({ owner: 'me' }, 'pen'), m.BoardInputError, 'cannot reassign ownership');
  assert.throws(() => m.parsePatch({ text: 'x' }, 'pen'), m.BoardInputError, 'text only for text elements');
  assert.deepEqual(m.parsePatch({ points: [1, 2, 3, 4] }, 'line'), { points: [1, 2, 3, 4] });
  assert.throws(() => m.parseOpRequest({ clientOpId: 'c', pageId: 'p', type: 'drop' }), m.BoardInputError);
  assert.throws(() => m.parseOpRequest({ clientOpId: 'c', pageId: 'p', type: 'delete' }), m.BoardInputError);
  assert.throws(() => m.parseOpRequest({ clientOpId: 'c', pageId: 'p', type: 'clearUser', data: {} }), m.BoardInputError);
});

test('applying operations is deterministic; update cannot change identity, owner or order', () => {
  let s = m.emptyState();
  s = m.applyOp(s, op(1, 'add', { data: el('a', 'u1', 'student', { z: 1 }) }));
  s = m.applyOp(s, op(2, 'add', { data: el('b', 'h', 'host', { z: 2 }) }));
  s = m.applyOp(s, op(3, 'update', { elementId: 'a', data: { points: [5, 5, 6, 6], owner: 'h', z: 99 } }));
  assert.deepEqual(s.p1.a.points, [5, 5, 6, 6]);
  assert.equal(s.p1.a.owner, 'u1');
  assert.deepEqual(m.pageElements(s, 'p1').map(e => e.id), ['a', 'b']);
  assert.equal(m.applyOp(s, op(4, 'add', { data: el('a') })), s, 'adding an existing id changes nothing');
  assert.equal(m.applyOp(s, op(4, 'delete', { elementId: 'ghost' })), s);
  const cleared = m.applyOp(s, op(5, 'clearUser', { data: { userId: 'u1' } }));
  assert.deepEqual(Object.keys(cleared.p1), ['b']);
  assert.deepEqual(m.applyOp(s, op(6, 'clearPage')).p1, {});
});

test('the replica applies operations strictly in order: duplicates dropped, early ones held until the gap fills', () => {
  const r = new m.BoardReplica();
  const ops = [1, 2, 3, 4].map(n => op(n, 'add', { data: el(`e${n}`, 'u1', 'student', { z: n }) }));
  assert.equal(r.receive(ops[0]), 'applied');
  assert.equal(r.receive(ops[2]), 'gap');
  assert.equal(r.receive(ops[3]), 'gap');
  assert.equal(r.seq, 1);
  assert.equal(r.receive(ops[2]), 'duplicate', 'a repeated early op is not stored twice');
  assert.equal(r.receive(ops[1]), 'applied');
  assert.equal(r.seq, 4, 'held operations are applied once the gap is filled');
  assert.equal(r.waiting, 0);
  assert.equal(r.receive(ops[0]), 'duplicate');
  assert.deepEqual(m.pageElements(r.state, 'p1').map(e => e.id), ['e1', 'e2', 'e3', 'e4']);
  // Reconnect: a full state from the server replaces the replica and keeps any later held op.
  const late = new m.BoardReplica();
  late.receive(op(6, 'add', { data: el('e6', 'u1', 'student', { z: 6 }) }));
  late.reset(5, m.applyAll(m.emptyState(), ops));
  assert.equal(late.seq, 6);
  assert.ok(late.state.p1.e6 && late.state.p1.e4);
});

test('who may change an element: owner, host always, assistant except the host', () => {
  const student = el('a', 's1', 'student');
  const host = el('b', 't', 'host');
  assert.equal(m.mayModify(student, 's1', 'student'), true);
  assert.equal(m.mayModify(student, 's2', 'student'), false);
  assert.equal(m.mayModify(host, 's1', 'student'), false);
  assert.equal(m.mayModify(student, 'as', 'assistant'), true);
  assert.equal(m.mayModify(host, 'as', 'assistant'), false);
  assert.equal(m.mayModify(host, 'other-host', 'host'), true);
});
