// 条纹歧义核心推理（纯函数，无 IO）。
//
// 虚拟相位刻度：读头报告的是物理高度在该读头周期上的余数
//   r = mod(h - phaseOffset, P)
// 资料 case.json 中所有读头的 phaseOffset 为 0（README 明示“读数用模周期的
// 余数表达”）；heads[*].setup 是读头装定参数（入位/资源安排用），不参与余数
// 格点平移。登记新读头时若声明了相位偏置，可显式设置 phaseOffset。
//
// 同一坐标系（同 mount + 同一次装夹 epoch + 同 zero）内的所有读数约束同一条
// 物理高度；两侧共享平移，因此按轴求跨周期候选交集，再用接缝跳变区间做联合
// 解释枚举。绝不对相邻点“就近取周期”——整周期跳变（如 step 2 与 6）必须保留
// 为并列可能解释，直到不同实际周期的测量把它们拉开。

export function mod(n, p) {
  if (!Number.isFinite(n) || !Number.isFinite(p) || p <= 0) {
    throw new RangeError(`mod 需要正数周期，得到 n=${n} p=${p}`);
  }
  const r = n % p;
  return r < 0 ? r + p : r;
}

export function inRange(value, range) {
  if (!range) return true;
  const [lo, hi] = range;
  return value >= lo && value <= hi;
}

// 满足 mod(h - phaseOffset, P) === reading 且落在 range（整数刻度）内的全部 h。
export function remainderCandidates(reading, period, range, phaseOffset = 0) {
  if (!Number.isInteger(reading) || !Number.isInteger(period)) {
    // 资料与本工具的刻度均为整数；非整数输入退化为数值扫描无意义，直接按同余
    // 关系做区间内整数枚举要求整数。
    throw new TypeError('相位刻度读数与周期必须是整数');
  }
  const [lo, hi] = range ?? [-100000, 100000];
  const residue = mod(reading + phaseOffset, period); // mod(h - off, P)=r => h ≡ r+off
  const out = [];
  // 找到 >= lo 的第一个同余值。
  let first = lo + mod(residue - lo, period);
  for (let h = first; h <= hi; h += period) out.push(h);
  return out;
}

export function headPeriod(head) {
  if (head == null) throw new Error('未知读头');
  const p = typeof head.period === 'number' ? head.period : head.periodValue;
  if (!Number.isFinite(p) || p <= 0) throw new Error(`读头 ${head.id ?? '?'} 周期无效`);
  return p;
}

// 一条测量对某轴高度的同余约束是否成立（用于订单判定后的解释复核）。
export function measurementMatches(h, measurement, head) {
  const p = headPeriod(head);
  const off = head.phaseOffset ?? 0;
  return mod(h - off, p) === mod(measurement.reading, p);
}

function cartesian(sets) {
  const keys = Object.keys(sets);
  let combos = [{}];
  for (const key of keys) {
    const next = [];
    for (const combo of combos) {
      for (const value of sets[key]) next.push({ ...combo, [key]: value });
    }
    combos = next;
  }
  return combos;
}

// 接缝关系：step 区间默认表示 h[to] - h[from] ∈ [lo, hi]（资料中即 y - x）。
function stepRelations(faces) {
  const rels = [];
  if (Array.isArray(faces?.steps)) {
    for (const s of faces.steps) rels.push({ from: s.from, to: s.to, range: s.range ?? s.step });
  }
  if (faces?.step) rels.push({ from: 'x', to: 'y', range: faces.step });
  return rels;
}

export function explanationSatisfiesOrder(explanation, order) {
  if (!order?.requirements) return true;
  for (const [axis, range] of Object.entries(order.requirements)) {
    if (axis === 'step' || axis === 'steps') continue; // 跳变区间单独判定
    if (explanation.heights[axis] === undefined) return false;
    if (!inRange(explanation.heights[axis], range)) return false;
  }
  const stepRange = order.requirements.step;
  if (stepRange && !inRange(explanation.step, stepRange)) return false;
  return true;
}

// 求解一个坐标系内的全部仍有可能的共同解释。
//
// ctx:
//   specimenId
//   faces      试件几何/装夹基准区间 { x:[lo,hi], y:[lo,hi], step:[lo,hi], steps? }
//   order      可选装配要求剖面
//   motion     当时运动界 [lo,hi]（作用于探针公共坐标；资料中与 faces 同界）
//   measurements  该坐标系内已被接受的真实读数
//   getHead(id) -> head 注册对象
//   frameLabel 可选
export function solveFrame(ctx) {
  const { faces = {}, order = null, motion = null, measurements = [], getHead } = ctx;
  const relations = stepRelations(faces);

  // 涉及的轴 = 试件 faces 中声明的轴 ∪ 读数中出现的轴（step 不是高度轴）。
  const axes = new Set(Object.keys(faces).filter(k => k !== 'step' && k !== 'steps'));
  for (const m of measurements) axes.add(m.axis);
  const axisList = [...axes].sort();

  // 每轴候选 = 装夹基准区间 ∩ 运动界 ∩ 该轴所有读数同余格点。
  const axisCandidates = {};
  const axisConstraints = {};
  for (const axis of axisList) {
    let range = faces[axis] ? [...faces[axis]] : null;
    if (motion) range = range ? [Math.max(range[0], motion[0]), Math.min(range[1], motion[1])] : [...motion];
    if (!range) range = [-100000, 100000];
    let candidates = null;
    const constraints = [];
    for (const m of measurements.filter(m => m.axis === axis)) {
      const head = getHead(m.head);
      const p = headPeriod(head);
      const off = head.phaseOffset ?? 0;
      const set = new Set(remainderCandidates(m.reading, p, range, off));
      constraints.push({ measurementId: m.id, head: m.head, period: p, reading: m.reading, phaseOffset: off });
      candidates = candidates === null ? [...set] : candidates.filter(h => set.has(h));
      if (candidates.length === 0) break;
    }
    axisCandidates[axis] = candidates ?? [...rangeInteger(range)];
    axisConstraints[axis] = constraints;
  }

  const rawCombos = cartesian(axisCandidates);
  const explanations = [];
  const contradictions = [];
  for (const combo of rawCombos) {
    const stepValues = {};
    let stepOk = true;
    const stepRels = [];
    for (const rel of relations) {
      if (combo[rel.from] === undefined || combo[rel.to] === undefined) { stepOk = false; break; }
      const d = combo[rel.to] - combo[rel.from];
      stepValues[`${rel.from}->${rel.to}`] = d;
      if (!inRange(d, rel.range)) { stepOk = false; break; }
      stepRels.push({ from: rel.from, to: rel.to, range: rel.range, value: d });
    }
    if (!stepOk) continue;
    // 记录每条读数对应的整周期阶次 k：h = r + off + kP（用于溯源展示）。
    const orders = {};
    for (const axis of axisList) {
      orders[axis] = axisConstraints[axis].map(c => {
        const h = combo[axis];
        const k = Math.round((h - c.reading - c.phaseOffset) / c.period);
        return { measurementId: c.measurementId, head: c.head, period: c.period, k };
      });
    }
    const explanation = {
      heights: { ...combo },
      step: stepRels.length ? stepRels[0].value : undefined,
      stepRelations: stepRels,
      orders,
      satisfiesOrder: order ? explanationSatisfiesOrder({ heights: combo, step: stepRels.length ? stepRels[0].value : undefined, stepRelations: stepRels }, order) : true,
    };
    explanations.push(explanation);
  }

  // 证据为空（没有任何读数）时不算矛盾，只是无证据。
  let status;
  if (measurements.length === 0) status = 'insufficient-evidence';
  else if (explanations.length === 0) status = 'inconsistent';
  else if (!order) status = 'explained';
  else {
    const pass = explanations.filter(e => e.satisfiesOrder);
    if (pass.length === explanations.length) status = 'proven-pass';
    else if (pass.length === 0) status = 'proven-fail';
    else status = 'ambiguous';
  }

  return {
    status,
    frameLabel: ctx.frameLabel ?? null,
    axes: axisList,
    axisCandidates,
    axisConstraints,
    explanations,
    passCount: order ? explanations.filter(e => e.satisfiesOrder).length : explanations.length,
    failCount: order ? explanations.filter(e => !e.satisfiesOrder).length : 0,
    measurementIds: measurements.map(m => m.id),
  };
}

function rangeInteger([lo, hi]) {
  const out = [];
  for (let h = lo; h <= hi; h++) out.push(h);
  return out;
}

// 给定当前求解结果与一个候选补测（头 + 轴），枚举该补测所有可能实读值及其
// 后果，判断它是否“真能产出合格依据”。
export function evaluateCandidate({ current, faces, order, motion, existingMeasurements, getHead, candidate }) {
  const { headId, axes } = candidate;
  const head = getHead(headId);
  const p = headPeriod(head);
  const off = head.phaseOffset ?? 0;

  // 对每个轴分别预测当前各解释会报出的余数；候选可含多轴（一次补测 campaign）。
  const axisPredictions = {};
  for (const axis of axes) {
    const values = new Set();
    for (const e of current.explanations) {
      if (e.heights[axis] === undefined) continue;
      values.add(mod(e.heights[axis] - off, p));
    }
    axisPredictions[axis] = [...values].sort((a, b) => a - b);
  }

  // 组合预测向量（多轴）。解释数量很小，直接按解释去重向量。
  const vectors = new Map();
  for (const e of current.explanations) {
    const vector = axes.map(a => mod((e.heights[a] ?? 0) - off, p));
    const key = vector.join('|');
    if (!vectors.has(key)) vectors.set(key, { readings: vector, explanationIndexes: [] });
    vectors.get(key).explanationIndexes.push(current.explanations.indexOf(e));
  }

  const outcomes = [];
  let discriminating = false;
  let canProvePass = false;
  let canProveFail = false;
  for (const { readings, explanationIndexes } of vectors.values()) {
    const hypothetical = [
      ...existingMeasurements,
      ...axes.map((axis, i) => ({ id: `__hyp_${headId}_${axis}_${readings[i]}`, axis, reading: readings[i], head: headId, hypothetical: true })),
    ];
    const result = solveFrame({ faces, order, motion, measurements: hypothetical, getHead, frameLabel: current.frameLabel });
    const conclusive = result.status === 'proven-pass' || result.status === 'proven-fail';
    if (conclusive) discriminating = true;
    if (result.status === 'proven-pass') canProvePass = true;
    if (result.status === 'proven-fail') canProveFail = true;
    outcomes.push({
      readings: axes.length === 1 ? readings[0] : readings,
      predictedExplanations: explanationIndexes,
      status: result.status,
      surviving: result.explanations.length,
      uniqueHeights: result.explanations.length === 1 ? result.explanations[0].heights : null,
    });
  }

  // 同周期同轴重复测量：预测读数集合通常只有一个且不改变解释集。
  const repeatsExisting = axes.every(axis =>
    existingMeasurements.some(m => m.axis === axis && m.head === headId));

  return {
    candidate: { head: headId, period: p, setup: head.setup ?? 0, axes },
    axisPredictions,
    outcomes,
    discriminating,
    canProvePass,
    canProveFail,
    repeatsExisting,
    // 若每种可能读数都给出一致结论（全部 pass 或全部 fail），则该补测无论
    // 实读如何都能终结歧义；否则它仍可能留下歧义（但特定读数可出证）。
    uniformlyConclusive: outcomes.length > 0 && outcomes.every(o => o.status === 'proven-pass' || o.status === 'proven-fail'),
  };
}

// 生成补测方案排序：能终结整周期歧义的异周期头优先；同周期原位快补标记为
// 快速但通常不能分清整周期跳变。
export function buildRetestPlan(args) {
  const { heads, axes, ...rest } = args;
  const options = [];
  for (const head of heads) {
    if (head.kind === 'delivery') continue;
    const candAxes = axes ?? args.requiredAxes ?? ['x', 'y'];
    options.push(evaluateCandidate({ ...rest, candidate: { headId: head.id, axes: candAxes } }));
    // 也评估单轴最小补测（每轴一条），便于“先补边缘点”。
    for (const axis of candAxes) {
      if (candAxes.length > 1) {
        options.push(evaluateCandidate({ ...rest, candidate: { headId: head.id, axes: [axis] } }));
      }
    }
  }
  options.sort((a, b) => {
    const score = o => (o.discriminating ? 2 : 0) + (o.uniformlyConclusive ? 1 : 0);
    return score(b) - score(a);
  });
  return options;
}
