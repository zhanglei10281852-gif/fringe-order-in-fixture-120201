import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  mod, remainderCandidates, solveFrame, buildRetestPlan,
} from './lib/fringe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const caseData = JSON.parse(await readFile(join(here, 'inputs', 'case.json'), 'utf8'));

const heads = caseData.heads;
const getHead = id => ({ id, ...heads[id] });
const faces = caseData.faces.sample;
const preciseOrder = { id: 'precise', requirements: caseData.orders.precise };
const sparseOrder = { id: 'sparse', requirements: caseData.orders.sparse };

const shortHistory = [
  { id: 'SX', axis: 'x', head: 'short', reading: 1 },
  { id: 'SY', axis: 'y', head: 'short', reading: 3 },
];
const widePair = [
  { id: 'WX', axis: 'x', head: 'wide', reading: 0 },
  { id: 'WY', axis: 'y', head: 'wide', reading: 2 },
];

test('模运算与余数候选格点', () => {
  assert.equal(mod(-1, 4), 3);
  assert.deepEqual(remainderCandidates(1, 4, [0, 9], 0), [1, 5, 9]);
  assert.deepEqual(remainderCandidates(3, 4, [0, 9], 0), [3, 7]);
  // setup 偏置定律 h ≡ r + offset (mod P)
  assert.deepEqual(remainderCandidates(0, 5, [0, 9], 2), [2, 7]);
  assert.throws(() => remainderCandidates(1, 0, [0, 9]), /正数周期/);
});

test('只有 short(P=4) 读数时保留三个共同解释，整周期跳变 d=6 未被抹掉', () => {
  const r = solveFrame({
    specimenId: 'sample', faces, order: preciseOrder, motion: [0, 9],
    measurements: shortHistory, getHead,
  });
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.explanations.length, 3);
  const tuples = r.explanations.map(e => `${e.heights.x},${e.heights.y},${e.step}`).sort();
  assert.deepEqual(tuples, ['1,3,2', '1,7,6', '5,7,2']);
  const passing = r.explanations.filter(e => e.satisfiesOrder);
  assert.equal(passing.length, 1);
  assert.deepEqual(passing[0].heights, { x: 5, y: 7 });
  assert.equal(passing[0].step, 2);
});

test('short 对宽松 sparse 剖面已全部满足（三种解释都在窗内）', () => {
  const r = solveFrame({
    specimenId: 'sample', faces, order: sparseOrder, motion: [0, 9],
    measurements: shortHistory, getHead,
  });
  assert.equal(r.status, 'proven-pass');
  assert.equal(r.passCount, 3);
});

test('加入 wide(P=5) 一对实际读数后跨周期交集唯一锁定 (5,7,d2) 并满足 precise', () => {
  const r = solveFrame({
    specimenId: 'sample', faces, order: preciseOrder, motion: [0, 9],
    measurements: [...shortHistory, ...widePair], getHead,
  });
  assert.equal(r.status, 'proven-pass');
  assert.equal(r.explanations.length, 1);
  const e = r.explanations[0];
  assert.deepEqual(e.heights, { x: 5, y: 7 });
  assert.equal(e.step, 2);
  assert.ok(e.satisfiesOrder);
  // 每条测量都记录了整周期阶次 k：h = reading + k*P（phaseOffset=0）。
  assert.equal(e.orders.x.find(o => o.measurementId === 'WX').k, 1); // wide x: 5 = 0 + 1*5
  assert.equal(e.orders.y.find(o => o.measurementId === 'WY').k, 1); // wide y: 7 = 2 + 1*5
  assert.equal(e.orders.x.find(o => o.measurementId === 'SX').k, 1); // short x: 5 = 1 + 1*4
});

test('若 wide 实读为 (1,3) 或 (1,2)，同一证据组合也能分别证明不合格', () => {
  for (const [rx, ry, expected] of [[1, 3, 'proven-fail'], [1, 2, 'proven-fail'], [0, 2, 'proven-pass']]) {
    const hyp = [
      ...shortHistory,
      { id: 'WX-H', axis: 'x', head: 'wide', reading: rx },
      { id: 'WY-H', axis: 'y', head: 'wide', reading: ry },
    ];
    const r = solveFrame({ specimenId: 'sample', faces, order: preciseOrder, motion: [0, 9], measurements: hyp, getHead });
    assert.equal(r.status, expected, `wide(${rx},${ry}) 应得 ${expected}，实际 ${r.status}`);
  }
});

test('无读数时证据不足；矛盾读数返回 inconsistent 而不是臆造解释', () => {
  const empty = solveFrame({ specimenId: 'x', faces, order: preciseOrder, measurements: [], getHead });
  assert.equal(empty.status, 'insufficient-evidence');
  const bad = solveFrame({
    specimenId: 'sample', faces, order: preciseOrder, motion: [0, 9],
    measurements: [
      ...shortHistory,
      { id: 'B1', axis: 'x', head: 'wide', reading: 4 }, // P5 r=4 -> h∈{4,9}; 与 short x {1,5,9} 交 {9}
      { id: 'B2', axis: 'y', head: 'wide', reading: 4 }, // h∈{4,9}; 与 short y {3,7} 交空
    ],
    getHead,
  });
  assert.equal(bad.status, 'inconsistent');
  assert.equal(bad.explanations.length, 0);
});

test('补测规划：wide 成对测量有区分力且每种实读都终结歧义；short 重复无区分力', () => {
  const current = solveFrame({
    specimenId: 'sample', faces, order: preciseOrder, motion: [0, 9],
    measurements: shortHistory, getHead,
  });
  const plan = buildRetestPlan({
    current, faces, order: preciseOrder, motion: [0, 9],
    existingMeasurements: shortHistory, getHead,
    heads: Object.entries(heads).map(([id, h]) => ({ id, ...h })),
    requiredAxes: ['x', 'y'],
  });
  const widePairOpt = plan.find(o => o.candidate.head === 'wide' && o.candidate.axes.length === 2);
  assert.ok(widePairOpt.discriminating);
  assert.ok(widePairOpt.uniformlyConclusive);
  assert.deepEqual(
    widePairOpt.outcomes.map(o => o.readings).map(v => v.join(',')).sort(),
    ['0,2', '1,2', '1,3'],
  );
  const shortPairOpt = plan.find(o => o.candidate.head === 'short' && o.candidate.axes.length === 2);
  assert.equal(shortPairOpt.discriminating, false);
  assert.equal(shortPairOpt.repeatsExisting, true);
  assert.equal(shortPairOpt.outcomes.length, 1);
  assert.equal(shortPairOpt.outcomes[0].status, 'ambiguous');
  // 排序把可出证的 wide 方案放在最前。
  assert.equal(plan[0].candidate.head, 'wide');
});

test('独立试件 other 的两条 short 读数唯一确定 (2,2,0)', () => {
  const otherFaces = caseData.faces.other;
  const r = solveFrame({
    specimenId: 'other', faces: otherFaces,
    order: { id: 'faces', requirements: otherFaces },
    measurements: [
      { id: 'OX', axis: 'x', head: 'short', reading: 2 },
      { id: 'OY', axis: 'y', head: 'short', reading: 2 },
    ], getHead,
  });
  assert.equal(r.status, 'proven-pass');
  assert.equal(r.explanations.length, 1);
  assert.deepEqual(r.explanations[0].heights, { x: 2, y: 2 });
  assert.equal(r.explanations[0].step, 0);
});
