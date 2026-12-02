// 命令行入口逻辑：所有命令输出 JSON（--text 仅影响少量人类可读摘要），
// 错误输出到 stderr 并以退出码 1 结束。库 API 见 ./project.mjs 与 ./fringe.mjs。

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { InspectionProject, InspectionError } from './project.mjs';
import { loadCase, evaluateScenario, runGoldenWorkflow, runIndependentWorkflow, SCENARIO_NAMES, summarizeAnalysis } from './scenario.mjs';
import { inspectInputs } from '../inspect-inputs.mjs';

export const TOOL_NAME = 'fringe-in-fixture-inspector';

export function parseArgs(argv) {
  const args = argv.slice(2);
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key;
      let value;
      if (eq >= 0) { key = a.slice(2, eq); value = a.slice(eq + 1); }
      else {
        key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) { value = next; i += 1; }
        else value = true;
      }
      if (flags[key] !== undefined) {
        flags[key] = Array.isArray(flags[key]) ? [...flags[key], value] : [flags[key], value];
      } else flags[key] = value;
    } else if (a.startsWith('-') && a.length > 1) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { command: positional.shift() ?? 'analyze', positional, flags };
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function intervalFlag(value) {
  if (value === true) throw new InspectionError('BAD_CLI', '区间参数需要形如 0,9');
  const parts = String(value).split(',').map(Number);
  if (parts.length !== 2 || parts.some(Number.isNaN)) throw new InspectionError('BAD_CLI', `区间格式应为 lo,hi：${value}`);
  return parts;
}

function rangeMapFlag(value) {
  // --range x=0,9 --range y=0,9 （可重复）
  const list = Array.isArray(value) ? value : [value];
  const out = {};
  for (const item of list) {
    const m = String(item).match(/^([A-Za-z]+)\s*=\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)$/);
    if (!m) throw new InspectionError('BAD_CLI', `区间参数应为 axis=lo,hi：${item}`);
    out[m[1]] = [Number(m[2]), Number(m[3])];
  }
  return out;
}

async function loadProject(flags) {
  if (!flags.project) throw new InspectionError('BAD_CLI', '该命令需要 --project <项目文件>');
  return InspectionProject.load(flags.project);
}

async function caseDataFromFlags(flags, positional) {
  const target = flags.case ?? positional[0] ?? null;
  const { data, path } = await loadCase(target);
  return { data, path };
}

// ---- 只读分析 ---------------------------------------------------------------
async function cmdAnalyze(flags, positional) {
  if (flags.project) {
    const project = await loadProject(flags);
    const specimen = flags.specimen ?? positional[0] ?? null;
    const order = flags.order ?? null;
    if (specimen) {
      return { tool: TOOL_NAME, project: flags.project, report: summarizeAnalysis(project.analyze(specimen, { orderId: order })), status: project.status() };
    }
    return { tool: TOOL_NAME, project: flags.project, status: project.status() };
  }
  const { data, path } = await caseDataFromFlags(flags, positional);
  const project = InspectionProject.fromCase(data, { caseSource: path });
  const specimens = Object.keys(data.faces ?? {});
  const report = {
    tool: TOOL_NAME,
    case: path,
    clock: project.state.clock,
    resources: project.state.resources,
    clamps: project.state.clamps,
    sessions: project.status().sessions,
    linkLosses: project.state.linkLosses,
    specimens: {},
    workflow: {
      openSharedZeroSessions: Object.values(project.state.sessions)
        .filter(s => s.status === 'open')
        .map(s => ({ session: s.id, zero: s.currentZero, mount: s.currentMount })),
    },
  };
  for (const sp of specimens) {
    report.specimens[sp] = {
      orders: Object.fromEntries(Object.keys(data.orders ?? {}).map(oid => [oid, summarizeAnalysis(project.analyze(sp, { orderId: oid }))])),
      facesBasis: summarizeAnalysis(project.analyze(sp, { orderId: null })),
    };
  }
  const samplePrecise = report.specimens.sample?.orders.precise;
  report.headline = buildHeadline(data, report, samplePrecise);
  return report;
}

function buildHeadline(data, report, precise) {
  const lines = [];
  if (precise) {
    const exps = precise.explanations.map(e => `(${e.heights.x},${e.heights.y})/跳变${e.step}${e.satisfiesOrder ? '✓' : '✗'}`);
    lines.push(`sample 对 precise 要求：${precise.verdict}，仍有 ${precise.explanationCount} 个共同解释 [${exps.join('；')}]`);
    if (precise.verdict === 'ambiguous') {
      const rec = precise.retestPlan?.find(o => o.discriminating && o.axes.length > 1) ?? precise.retestPlan?.find(o => o.discriminating);
      if (rec) lines.push(`建议有区分力补测：${rec.head}（周期 ${rec.period}）${rec.axes.join('+')}，可能读数后果 ${rec.outcomes.map(o => `${JSON.stringify(o.readings)}→${o.status}`).join('，')}`);
      const short = precise.retestPlan?.find(o => o.head === 'short' && o.axes.length > 1);
      if (short) lines.push('short 同周期原位补测不能拉开整周期跳变（重复测量不改变解释集）。');
    }
  }
  if (report.workflow.openSharedZeroSessions.length) {
    lines.push('存在共用零点的进行中读数组：' + report.workflow.openSharedZeroSessions.map(s => `${s.session}@${s.mount}/${s.zero}`).join('、') + '；安排同零补测前须先 finish 或显式确认协调，不得用新零点续读。');
  }
  if ((data.history ?? []).some(e => Array.isArray(e) && e[0] === 'linkLost')) {
    lines.push('历史含 linkLost：一侧读头已失去原相位零点，需以不同实际周期的测量重建区分依据。');
  }
  return lines;
}

async function cmdReplay(flags, positional) {
  const name = positional[0] ?? flags.scenario;
  if (!name) throw new InspectionError('BAD_CLI', `用法：replay <${SCENARIO_NAMES.join('|')}> [case.json]`);
  const { data } = await caseDataFromFlags(flags, positional.slice(1));
  const result = await evaluateScenario(data, name);
  const { project, ...serializable } = result;
  return { tool: TOOL_NAME, ...serializable };
}

async function cmdReplayAll(flags, positional) {
  const { data } = await caseDataFromFlags(flags, positional);
  const summaries = [];
  for (const name of SCENARIO_NAMES) {
    const r = await evaluateScenario(data, name);
    summaries.push({
      scenario: name,
      events: r.events.map(e => ({ index: e.index, disposition: e.disposition, code: e.code ?? null, type: e.type })),
      analyses: Object.fromEntries(Object.entries(r.analyses).map(([sp, a]) => [sp, {
        precise: a.orders.precise ? { verdict: a.orders.precise.verdict, count: a.orders.precise.explanationCount } : null,
        faces: { verdict: a.faces.verdict, count: a.faces.explanationCount },
      }])),
    });
  }
  return { tool: TOOL_NAME, scenarios: summaries };
}

async function cmdDemo(flags, positional) {
  const { data } = await caseDataFromFlags(flags, positional);
  const { trace } = await runGoldenWorkflow(data);
  return { tool: TOOL_NAME, goldenWorkflow: trace };
}

async function cmdIndependent(flags, positional) {
  const { data } = await caseDataFromFlags(flags, positional);
  const result = await runIndependentWorkflow(data);
  const { project, ...serializable } = result;
  return { tool: TOOL_NAME, ...serializable };
}

async function cmdCheck(flags, positional) {
  const dir = positional[0] ?? flags.dir ?? new URL('../inputs/', import.meta.url).pathname;
  const files = await inspectInputs(dir);
  return { tool: TOOL_NAME, directory: dir, files };
}

// ---- 持久化项目工作流 -------------------------------------------------------
async function cmdInit(flags) {
  if (!flags.project) throw new InspectionError('BAD_CLI', 'init 需要 --project <项目文件>');
  const { data, path } = await caseDataFromFlags(flags, []);
  const project = InspectionProject.fromCase(data, { caseSource: path, includeHistory: flags['no-history'] !== true });
  await project.save(flags.project);
  return { tool: TOOL_NAME, initialized: flags.project, case: path, status: project.status() };
}

async function cmdRegister(flags, positional) {
  const project = await loadProject(flags);
  const kind = positional[0];
  const id = flags.id ?? positional[1];
  if (!kind || !id) throw new InspectionError('BAD_CLI', '用法：register <period|head|zero|station|specimen|order> <id> [--options]');
  let payload = { id };
  if (kind === 'period') payload = { id, modulus: flags.modulus ?? flags.period };
  if (kind === 'head') {
    payload = {
      id, period: flags.period ?? flags.modulus,
      setup: flags.setup ?? 0, phaseOffset: flags['phase-offset'] ?? 0,
      kind: flags.kind ?? 'cheap', model: flags.model ?? null,
    };
  }
  if (kind === 'zero') payload = { id, valid: flags.valid ? intervalFlag(flags.valid) : null, note: flags.note ?? null };
  if (kind === 'station') {
    payload = {
      id, kind: flags.kind ?? 'generic', zero: flags.zero ?? null,
      motion: flags.motion ? intervalFlag(flags.motion) : null, note: flags.note ?? null,
    };
  }
  if (kind === 'specimen') payload = { id, faces: rangeMapFlag(flags.range ?? flags.faces) };
  if (kind === 'order') payload = { id, requirements: rangeMapFlag(flags.requirement ?? flags.range) };
  const entity = project.register(kind, payload);
  await project.save(flags.project);
  return { tool: TOOL_NAME, registered: { kind, entity }, status: project.status() };
}

async function cmdStatus(flags) {
  const project = await loadProject(flags);
  return { tool: TOOL_NAME, project: flags.project, status: project.status() };
}

async function cmdIngest(flags, positional) {
  const project = await loadProject(flags);
  const tuples = positional.length ? positional : (flags.event ? [flags.event] : []);
  if (!tuples.length) throw new InspectionError('BAD_CLI', '请提供事件 JSON 元组，例如 \'["load","sample","a1"]\'');
  const results = [];
  for (const text of tuples) {
    const raw = JSON.parse(text);
    const r = project.ingest(raw, { soft: true });
    results.push(r.ok === false ? { ok: false, ...r.rejected } : { ok: true, seq: r.seq, measurementId: r.measurement?.id ?? null });
  }
  await project.save(flags.project);
  return { tool: TOOL_NAME, project: flags.project, results, status: project.status() };
}

async function cmdSchedule(flags) {
  const project = await loadProject(flags);
  const command = project.scheduleRetest({
    specimen: flags.specimen, mount: flags.mount ?? null, zero: flags.zero,
    headId: flags.head, axes: String(flags.axes ?? 'x,y').split(',').map(s => s.trim()),
    at: flags.at === undefined ? null : Number(flags.at),
    orderId: flags.order ?? null,
    acknowledgeSharedZero: flags['confirm-shared-zero'] === true,
  });
  await project.save(flags.project);
  return { tool: TOOL_NAME, scheduled: command };
}

async function cmdAck(flags, positional) {
  const project = await loadProject(flags);
  const id = flags.command ?? positional[0];
  const cmd = project.ackCommand(id);
  await project.save(flags.project);
  return { tool: TOOL_NAME, acked: cmd };
}

async function cmdReceive(flags) {
  const project = await loadProject(flags);
  const id = flags.command;
  let events;
  if (flags.events) events = JSON.parse(await readFile(flags.events, 'utf8'));
  else if (flags.event) events = [JSON.parse(flags.event)];
  else throw new InspectionError('BAD_CLI', 'receive 需要 --events <json文件> 或 --event \'<tuple>\'');
  const result = project.receiveReadings(id, events);
  await project.save(flags.project);
  return { tool: TOOL_NAME, ...result, analysis: summarizeAnalysis(project.analyze(result.command.specimen, { orderId: result.command.orderId })) };
}

async function cmdRelease(flags) {
  const project = await loadProject(flags);
  const cert = project.issueRelease({ specimen: flags.specimen, orderId: flags.order ?? null, mount: flags.mount ?? null });
  await project.save(flags.project);
  return { tool: TOOL_NAME, certificate: cert };
}

async function cmdCertificates(flags) {
  const project = await loadProject(flags);
  return { tool: TOOL_NAME, certificates: project.status().certificates };
}

async function cmdDeps(flags, positional) {
  const project = await loadProject(flags);
  const id = flags.certificate ?? positional[0];
  return { tool: TOOL_NAME, ...project.certificateDependencies(id) };
}

async function cmdApplyNext(flags) {
  const project = await loadProject(flags);
  const app = project.applyDownstream({ specimen: flags.specimen, mount: flags.mount ?? null });
  await project.save(flags.project);
  return { tool: TOOL_NAME, application: app };
}

async function cmdDeliver(flags) {
  const project = await loadProject(flags);
  const rec = project.confirmDelivery({
    certificateId: flags.certificate,
    stationId: flags.station ?? 'dock',
    physicalSpecimen: flags.physical ?? null,
    confirmed: flags.confirmed !== false,
  });
  await project.save(flags.project);
  return { tool: TOOL_NAME, delivery: rec };
}

const COMMANDS = {
  analyze: cmdAnalyze,
  replay: cmdReplay,
  'replay-all': cmdReplayAll,
  demo: cmdDemo,
  independent: cmdIndependent,
  check: cmdCheck,
  init: cmdInit,
  register: cmdRegister,
  status: cmdStatus,
  ingest: cmdIngest,
  schedule: cmdSchedule,
  ack: cmdAck,
  receive: cmdReceive,
  release: cmdRelease,
  certificates: cmdCertificates,
  deps: cmdDeps,
  'apply-next': cmdApplyNext,
  deliver: cmdDeliver,
};

export async function runCli(argv = process.argv) {
  const { command, positional, flags } = parseArgs(argv);
  const handler = COMMANDS[command];
  if (!handler) {
    throw new InspectionError('UNKNOWN_COMMAND',
      `未知命令：${command}\n可用命令：${Object.keys(COMMANDS).join(', ')}`,
      { command, available: Object.keys(COMMANDS) });
  }
  const result = await handler(flags, positional);
  if (result !== undefined) emit(result);
}

export async function main() {
  try {
    await runCli(process.argv);
  } catch (error) {
    if (error instanceof InspectionError) {
      process.stderr.write(`错误[${error.code}] ${error.message}\n`);
      if (error.details && Object.keys(error.details).length) {
        process.stderr.write(JSON.stringify(error.details, null, 2) + '\n');
      }
    } else {
      process.stderr.write(`${error?.stack ?? error}\n`);
    }
    process.exitCode = 1;
  }
}

// 供 `node inspect-tool.mjs ...` 直接运行。
const invokedPath = process.argv[1] ? basename(process.argv[1]) : '';
if (invokedPath === 'inspect-tool.mjs' || invokedPath === 'inspect.mjs' || invokedPath === 'inspect-fixture.mjs') {
  await main();
}
