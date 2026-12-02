// 场景回放与端到端演示：case.json 的 inputs.* 是一组带预期规则的事件脚本。
// 每个命名脚本都在“已载入 history 的全新项目”上回放，避免场景间状态污染。

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InspectionProject, normalizeEvent } from './project.mjs';

export const SCENARIO_NAMES = [
  'wide', 'wrongZero', 'remove', 'other',
  'neighborFinish', 'neighborRestart', 'otherComplete',
];

export async function loadCase(target) {
  const defaultPath = new URL('../inputs/case.json', import.meta.url);
  let path = target ? resolvePath(target) : fileURLToPath(defaultPath);
  let st;
  try { st = await stat(path); } catch {
    throw new Error(`找不到资料：${path}`);
  }
  if (st.isDirectory()) path = join(path, 'case.json');
  const text = await readFile(path, 'utf8');
  let data;
  try { data = JSON.parse(text); } catch (error) {
    throw new Error(`case.json 不是合法 JSON：${error.message}`);
  }
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('case.json 外层应为对象');
  }
  return { data, path };
}

function resolvePath(p) {
  // 相对当前工作目录解析（CLI 通常从仓库根运行）。
  return p.startsWith('/') ? p : join(process.cwd(), p);
}

export function normalizeScript(script) {
  if (Array.isArray(script) && script.length > 0 && Array.isArray(script[0])) {
    return script; // 事件序列
  }
  if (Array.isArray(script) && script.length > 0 && typeof script[0] === 'string') {
    return [script]; // 单个事件元组
  }
  if (Array.isArray(script)) return script;
  throw new Error('场景脚本必须是事件元组或事件元组数组');
}

// 找出脚本直接涉及的试件与工位。
function scriptSubjects(events) {
  const specimens = new Set();
  const mounts = new Set();
  const sessions = new Set();
  for (const raw of events) {
    const ev = Array.isArray(raw) ? { type: raw[0], specimen: raw[1], mount: raw[2], session: raw[1] } : raw;
    if (ev?.type === 'fringe' || ev?.type === 'load' || ev?.type === 'detach') {
      if (ev.specimen) specimens.add(ev.specimen);
      if (ev.mount) mounts.add(ev.mount);
    }
    if (ev?.type === 'start' || ev?.type === 'finish') {
      if (ev.session) sessions.add(ev.session);
      if (ev.mount) mounts.add(ev.mount);
    }
  }
  return { specimens: [...specimens], mounts: [...mounts], sessions: [...sessions] };
}

// 对一个命名场景做回放并给出结构化结论。
export async function evaluateScenario(caseData, name) {
  const script = caseData.inputs?.[name];
  if (script === undefined) throw new Error(`未知场景：${name}（可用：${SCENARIO_NAMES.join(', ')}）`);
  const events = normalizeScript(script);
  const project = InspectionProject.fromCase(caseData);
  const baseline = project.analyze('sample', { orderId: 'precise' });

  const replay = [];
  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i];
    const result = project.ingest(raw, { soft: true });
    let normalized = null;
    try { normalized = normalizeEvent(raw); } catch { /* 格式错误已在 audit */ }
    if (result.ok === false) {
      replay.push({ index: i, raw, type: result.rejected.type ?? normalized?.type ?? null, disposition: 'rejected', code: result.rejected.code, message: result.rejected.message, details: result.rejected.details });
    } else {
      replay.push({
        index: i, raw, type: result.event?.type ?? normalized?.type ?? null,
        disposition: 'accepted', seq: result.seq,
        measurementId: result.measurement?.id ?? null,
        detail: result.detail ?? null,
      });
    }
  }

  const { specimens } = scriptSubjects(events);
  const analyses = {};
  for (const specimen of specimens.length ? specimens : ['sample']) {
    const orders = Object.keys(caseData.orders ?? {});
    analyses[specimen] = {
      orders: Object.fromEntries(orders.map(oid => [oid, summarizeAnalysis(project.analyze(specimen, { orderId: oid }))])),
      faces: summarizeAnalysis(project.analyze(specimen, { orderId: null })),
    };
  }

  return {
    scenario: name,
    baseline: {
      samplePreciseVerdict: baseline.verdict,
      explanationCount: baseline.primary.explanations.length,
      explanations: baseline.primary.explanations.map(publicExplanation),
      recommended: pickRecommendation(baseline.retestPlan),
    },
    events: replay,
    clock: project.state.clock,
    state: project.status(),
    analyses,
    project, // 供调用方继续驱动工作流；CLI 序列化时忽略。
  };
}

export function summarizeAnalysis(a) {
  return {
    verdict: a.verdict,
    currentClamp: a.currentClamp,
    primaryFrame: a.primaryFrame,
    status: a.primary?.status ?? null,
    explanationCount: a.primary?.explanations.length ?? 0,
    passCount: a.primary?.passCount ?? 0,
    failCount: a.primary?.failCount ?? 0,
    axisCandidates: a.primary?.axisCandidates ?? null,
    explanations: (a.primary?.explanations ?? []).map(publicExplanation),
    retestPlan: a.retestPlan ? a.retestPlan.map(publicOption) : null,
  };
}

function publicExplanation(e) {
  return { heights: e.heights, step: e.step, satisfiesOrder: e.satisfiesOrder, orders: e.orders };
}

function publicOption(o) {
  return {
    head: o.candidate.head, period: o.candidate.period, axes: o.candidate.axes,
    discriminating: o.discriminating, uniformlyConclusive: o.uniformlyConclusive,
    canProvePass: o.canProvePass, canProveFail: o.canProveFail,
    repeatsExisting: o.repeatsExisting,
    axisPredictions: o.axisPredictions,
    outcomes: o.outcomes.map(o2 => ({ readings: o2.readings, status: o2.status, surviving: o2.surviving, uniqueHeights: o2.uniqueHeights })),
  };
}

function pickRecommendation(plan) {
  if (!plan?.length) return null;
  const best = plan.find(o => o.discriminating && o.candidate.axes.length > 1) ?? plan.find(o => o.discriminating) ?? plan[0];
  return publicOption(best);
}

// 端到端黄金流程：基线歧义 → 先正当 finish 共用零点会话 → 安排 wide 副测头
// （资源窗口内、无冲突）→ probeAck → 接收 inputs.wide 实际读数 → 唯一合格
// 解释 → 签发放行凭证（依赖四条真测）→ 交货工位凭证+实物确认收走。
// 传 { deliver: false } 可停在签发之后，便于调用方继续测试交货规则。
export async function runGoldenWorkflow(caseData, { deliver = true } = {}) {
  const trace = [];
  const log = (step, payload) => trace.push({ step, ...payload });

  const project = InspectionProject.fromCase(caseData);
  log('seed', { status: project.status().counts });

  const baseline = project.analyze('sample', { orderId: 'precise' });
  log('baseline-analysis', {
    verdict: baseline.verdict,
    explanations: baseline.primary.explanations.map(publicExplanation),
    recommendation: pickRecommendation(baseline.retestPlan),
  });

  // 另一组（邻台 b1）仍在 z1 上的进行中会话：先用它自己的 finish 在 z1 校准
  // 区间内（t=5）正当结束，而不是拿 z2 悄悄续读。
  const finishRes = project.ingest(caseData.inputs.neighborFinish, { soft: false });
  log('neighbor-finish', { seq: finishRes.seq, event: finishRes.event });

  // 安排 wide 补测：t=6 落在资源窗口 [3,6] 与 z1 校准 [0,9] 内。
  const command = project.scheduleRetest({
    specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide',
    axes: ['x', 'y'], at: 6, orderId: 'precise',
  });
  log('schedule-retest', { command });

  const ack = project.ackCommand(command.id);
  log('probe-ack', { commandId: ack.id, status: ack.status });

  const received = project.receiveReadings(command.id, caseData.inputs.wide);
  log('receive-readings', {
    commandId: command.id,
    measurements: received.measurements.map(m => ({ id: m.id, axis: m.axis, head: m.head, reading: m.reading, raw: m.raw })),
  });

  const after = project.analyze('sample', { orderId: 'precise' });
  log('after-retest-analysis', {
    verdict: after.verdict,
    explanations: after.primary.explanations.map(publicExplanation),
  });

  const cert = project.issueRelease({ specimen: 'sample', orderId: 'precise', mount: 'a1' });
  log('issue-release', { certificateId: cert.id, dependsOn: cert.dependsOn, uniqueExplanation: cert.uniqueExplanation });

  const deps = project.certificateDependencies(cert.id);
  log('certificate-dependencies', {
    certificateId: cert.id,
    measurements: deps.measurements.map(m => ({ id: m.id, seq: m.seq, axis: m.axis, head: m.head, reading: m.reading, raw: m.raw })),
  });

  let delivery = null;
  if (deliver) {
    delivery = project.confirmDelivery({ certificateId: cert.id, stationId: 'dock', physicalSpecimen: 'sample', confirmed: true });
    log('delivery-confirmed', delivery);
  }

  return { trace, project, certificate: cert, delivery };
}

// 独立位 other 的完整合格路径：load + 两侧短周期读数 → 证明合格 → 申请后续办理。
export async function runIndependentWorkflow(caseData) {
  const project = InspectionProject.fromCase(caseData, { includeHistory: false });
  const results = [];
  for (const ev of caseData.inputs.otherComplete) {
    results.push(project.ingest(ev, { soft: false }));
  }
  const analysis = project.analyze('other', { orderId: null });
  const app = project.applyDownstream({ specimen: 'other', mount: 'i1' });
  return {
    project,
    ingest: results.map(r => ({ seq: r.seq, measurementId: r.measurement?.id ?? null })),
    analysis: summarizeAnalysis(analysis),
    application: app,
  };
}
