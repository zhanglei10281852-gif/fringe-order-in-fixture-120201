import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { InspectionProject, InspectionError } from './lib/project.mjs';
import { evaluateScenario, runGoldenWorkflow, runIndependentWorkflow, SCENARIO_NAMES } from './lib/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const entry = fileURLToPath(new URL('./inspect-tool.mjs', import.meta.url));
const casePath = join(here, 'inputs', 'case.json');
const caseData = JSON.parse(await readFile(casePath, 'utf8'));

async function freshProject(includeHistory = true) {
  return InspectionProject.fromCase(caseData, { caseSource: casePath, includeHistory });
}

test('资料种子：登记册、资源窗口与基线历史全部入库', async () => {
  const p = await freshProject();
  const s = p.state;
  assert.deepEqual(Object.keys(s.registry.heads).sort(), ['short', 'wide']);
  assert.equal(s.registry.heads.wide.period, 5);
  assert.equal(s.registry.heads.wide.setup, 2);
  assert.deepEqual(s.registry.zeros.z1.valid, [0, 9]);
  assert.deepEqual(s.registry.zeros.z2.valid, [10, 20]);
  assert.equal(s.registry.stations.a1.motion[1], 9);
  assert.equal(s.registry.stations.i1.kind, 'independent');
  assert.equal(s.registry.stations.b1.zero, 'z1');
  assert.ok(s.registry.stations.dock);
  assert.deepEqual(s.resources.wideWindow, [3, 6]);
  assert.deepEqual(s.resources.dependent, ['b1']);
  assert.equal(s.measurements.length, 2);
  assert.equal(s.clamps.a1.specimen, 'sample');
  assert.equal(s.sessions.neighbor.generations[0].zero, 'z1');
  assert.equal(s.linkLosses.length, 1);
});

test('场景 wide：wide 实读被接受，sample/precise 收敛为唯一合格解释并可出证', async () => {
  const r = await evaluateScenario(caseData, 'wide');
  assert.equal(r.events[0].disposition, 'accepted');
  assert.equal(r.events[1].disposition, 'accepted');
  const precise = r.analyses.sample.orders.precise;
  assert.equal(precise.verdict, 'proven-pass');
  assert.equal(precise.explanationCount, 1);
  assert.deepEqual(precise.explanations[0].heights, { x: 5, y: 7 });
  const p = r.project;
  const cert = p.issueRelease({ specimen: 'sample', orderId: 'precise', mount: 'a1' });
  assert.equal(cert.id, 'CERT-0001');
  assert.deepEqual(cert.dependsOn, ['M0002', 'M0003', 'M0006', 'M0007']);
  const deps = p.certificateDependencies(cert.id);
  assert.equal(deps.measurements.length, 4);
  assert.deepEqual(deps.measurements.map(m => m.reading), [1, 3, 0, 2]);
  assert.ok(deps.measurements.every(m => Array.isArray(m.raw) && m.raw[0] === 'fringe'));
});

test('场景 wrongZero：z2 在声明校准起点 10 之前的报告被拒绝且不改变结论', async () => {
  const r = await evaluateScenario(caseData, 'wrongZero');
  assert.equal(r.events[0].disposition, 'rejected');
  assert.equal(r.events[0].code, 'ZERO_CALIBRATION_NOT_EFFECTIVE');
  assert.match(r.events[0].message, /z2/);
  assert.equal(r.analyses.sample.orders.precise.verdict, 'ambiguous');
  const p = r.project;
  assert.throws(() => p.issueRelease({ specimen: 'sample', orderId: 'precise' }), e => e.code === 'RELEASE_NOT_PROVEN');
});

test('z2 在校准区间端点 t=10 的显式 start 合法；t=9 则无效', async () => {
  const p = await freshProject();
  const ok = p.ingest(['start', 'probe2', 'a1', 'z2', 10], { soft: false });
  assert.equal(ok.seq > 0, true);
  const p2 = await freshProject();
  const bad = p2.ingest(['fringe', 'sample', 'x', 'short', 1, 'a1', 'z2', 9], { soft: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.rejected.code, 'ZERO_CALIBRATION_NOT_EFFECTIVE');
});

test('场景 remove：拆夹后签发原装夹放行单与新读数均被禁止', async () => {
  const r = await evaluateScenario(caseData, 'remove');
  assert.equal(r.events[0].disposition, 'accepted');
  assert.equal(r.project.state.clamps.a1, undefined);
  const p = r.project;
  assert.throws(() => p.issueRelease({ specimen: 'sample', orderId: 'precise', mount: 'a1' }),
    e => e.code === 'RELEASE_AFTER_DETACH');
  const reading = p.ingest(['fringe', 'sample', 'x', 'short', 5, 'a1', 'z1'], { soft: true });
  assert.equal(reading.ok, false);
  assert.equal(reading.rejected.code, 'SPECIMEN_NOT_CLAMPED');
  assert.throws(() => p.scheduleRetest({ specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', at: 6 }),
    e => e.code === 'SPECIMEN_REMOVED');
});

test('场景 other（未装夹）的读数被拒绝；otherComplete 证明独立位并可申请后续办理', async () => {
  const bare = await evaluateScenario(caseData, 'other');
  assert.equal(bare.events[0].disposition, 'rejected');
  assert.equal(bare.events[0].code, 'SPECIMEN_NOT_CLAMPED');

  const flow = await runIndependentWorkflow(caseData);
  assert.equal(flow.analysis.verdict, 'explained');
  assert.deepEqual(flow.analysis.explanations[0].heights, { x: 2, y: 2 });
  assert.equal(flow.application.kind, 'downstream-processing');
  assert.equal(flow.application.mount, 'i1');
  assert.deepEqual(flow.application.basisMeasurementIds, ['M0002', 'M0003']);
  // 非独立工位不能申请独立位后续办理。
  const p = await freshProject();
  assert.throws(() => p.applyDownstream({ specimen: 'sample', mount: 'a1' }), e => e.code === 'NOT_INDEPENDENT_STATION');
});

test('邻台会话：finish 必须用同一零点；restart 到 z2@10 是显式换零世代', async () => {
  const fin = await evaluateScenario(caseData, 'neighborFinish');
  assert.equal(fin.events[0].disposition, 'accepted');
  assert.equal(fin.project.state.sessions.neighbor.status, 'finished');

  const rs = await evaluateScenario(caseData, 'neighborRestart');
  assert.equal(rs.events[0].disposition, 'accepted');
  const session = rs.project.state.sessions.neighbor;
  assert.equal(session.generations[0].status, 'restarted');
  assert.equal(session.generations[1].zero, 'z2');
  assert.equal(session.generations[1].startTick, 10);

  const p = await freshProject();
  const mismatch = p.ingest(['finish', 'neighbor', 'b1', 'z2', 5], { soft: true });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.rejected.code, 'SESSION_ZERO_MISMATCH');
});

test('安排 wide 补测：共用零点开放会话构成冲突；finish 后在资源窗口内可安排', async () => {
  const p = await freshProject();
  assert.throws(() => p.scheduleRetest({
    specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', axes: ['x', 'y'], at: 6,
  }), e => e.code === 'SHARED_ZERO_SESSION_ACTIVE' && /neighbor@b1/.test(e.message));

  p.ingest(caseData.inputs.neighborFinish);
  const cmd = p.scheduleRetest({ specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', axes: ['x', 'y'], at: 6 });
  assert.equal(cmd.status, 'scheduled');
  assert.deepEqual(cmd.conflicts, []);
  assert.match(cmd.resourceWarnings[0], /\[3,6\]/);

  assert.throws(() => p.scheduleRetest({
    specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', axes: ['x', 'y'], at: 7,
  }), e => e.code === 'RESOURCE_WINDOW_CLOSED');

  // 显式确认共用中断也可以在冲突存在时安排（记录确认）。
  const p2 = await freshProject();
  const cmd2 = p2.scheduleRetest({
    specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', axes: ['x'], at: 5,
    acknowledgeSharedZero: true,
  });
  assert.equal(cmd2.sharedZeroAcknowledged, true);
  assert.equal(cmd2.conflicts.length, 1);
});

test('黄金工作流：安排→ack→接收真读→凭证依赖四条真测→交货凭证+实物核对', async () => {
  const { trace, project, certificate } = await runGoldenWorkflow(caseData);
  const steps = Object.fromEntries(trace.map(t => [t.step, t]));
  assert.equal(steps['baseline-analysis'].verdict, 'ambiguous');
  assert.equal(steps['after-retest-analysis'].verdict, 'proven-pass');
  assert.deepEqual(certificate.dependsOn, ['M0002', 'M0003', 'M0007', 'M0008']);

  // 接收的读数与命令计划不一致会被拒绝。
  const p = await freshProject();
  p.ingest(caseData.inputs.neighborFinish);
  const cmd = p.scheduleRetest({ specimen: 'sample', mount: 'a1', zero: 'z1', headId: 'wide', axes: ['x', 'y'], at: 6 });
  p.ackCommand(cmd.id);
  assert.throws(() => p.receiveReadings(cmd.id, [
    ['fringe', 'sample', 'x', 'short', 1, 'a1', 'z1'],
  ]), e => e.code === 'COMMAND_PLAN_MISMATCH');

  // 交货必须凭证 + 实物一致（使用停在签发后的黄金流程，避免已确认交货）。
  const p3 = (await runGoldenWorkflow(caseData, { deliver: false })).project;
  const certId = p3.state.certificateOrder[0];
  assert.throws(() => p3.confirmDelivery({ certificateId: certId, physicalSpecimen: 'other' }),
    e => e.code === 'DELIVERY_PHYSICAL_MISMATCH');
  const dlv = p3.confirmDelivery({ certificateId: certId, stationId: 'dock', physicalSpecimen: 'sample' });
  assert.equal(dlv.station, 'dock');
  assert.equal(dlv.physicalConfirmed, true);
  assert.throws(() => p3.confirmDelivery({ certificateId: certId }), e => e.code === 'DELIVERY_ALREADY_CONFIRMED');
  assert.throws(() => p3.confirmDelivery({ certificateId: 'CERT-9999' }), e => e.code === 'UNKNOWN_CERTIFICATE');
});

test('登记新读头/周期/试件/工位/订单并持久化往返', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fringe-proj-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'project.json');
  const p = await freshProject();
  p.register('period', { id: 'p3', modulus: 3 });
  p.register('head', { id: 'ultra', period: 'p3', setup: 1, kind: 'auxiliary' });
  p.register('station', { id: 's9', kind: 'main', zero: 'z2', motion: [10, 20] });
  p.register('specimen', { id: 'widget', faces: { x: [10, 20], y: [10, 20], step: [0, 2] } });
  p.register('order', { id: 'tight', requirements: { x: [12, 18], y: [12, 18], step: [0, 1] } });
  await p.save(file);

  const loaded = await InspectionProject.load(file);
  assert.equal(loaded.state.registry.heads.ultra.period, 3);
  assert.deepEqual(loaded.state.registry.stations.s9.motion, [10, 20]);
  assert.deepEqual(loaded.state.registry.specimens.widget.faces.step, [0, 2]);
  assert.equal(loaded.state.registry.orders.tight.requirements.x[0], 12);
  assert.equal(loaded.state.measurements.length, 2); // 历史台账随项目持久化
  assert.throws(() => p.register('head', { id: 'ultra', period: 3 }), e => e.code === 'ALREADY_REGISTERED');
});

test('场景清单完整且 replay-all 覆盖七个脚本', async () => {
  assert.deepEqual(SCENARIO_NAMES, ['wide', 'wrongZero', 'remove', 'other', 'neighborFinish', 'neighborRestart', 'otherComplete']);
  const out = spawnSync(process.execPath, [entry, 'replay-all', casePath], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const json = JSON.parse(out.stdout);
  assert.equal(json.scenarios.length, 7);
  const byName = Object.fromEntries(json.scenarios.map(s => [s.scenario, s]));
  assert.ok(byName.wide.events.every(e => e.disposition === 'accepted'));
  assert.equal(byName.wrongZero.events[0].code, 'ZERO_CALIBRATION_NOT_EFFECTIVE');
  assert.equal(byName.remove.events[0].disposition, 'accepted');
});

test('CLI analyze/demo/replay 子进程契约', () => {
  const analyze = spawnSync(process.execPath, [entry, 'analyze', casePath], { encoding: 'utf8' });
  assert.equal(analyze.status, 0, analyze.stderr);
  const a = JSON.parse(analyze.stdout);
  assert.equal(a.tool, 'fringe-in-fixture-inspector');
  assert.match(a.headline[0], /sample 对 precise 要求：ambiguous/);
  assert.ok(a.headline.some(l => /wide/.test(l) && /区分力/.test(l)));

  const replay = spawnSync(process.execPath, [entry, 'replay', 'wide', casePath], { encoding: 'utf8' });
  assert.equal(replay.status, 0, replay.stderr);
  const r = JSON.parse(replay.stdout);
  assert.equal(r.scenario, 'wide');
  assert.equal(r.analyses.sample.orders.precise.verdict, 'proven-pass');

  const demo = spawnSync(process.execPath, [entry, 'demo', casePath], { encoding: 'utf8' });
  assert.equal(demo.status, 0, demo.stderr);
  const d = JSON.parse(demo.stdout);
  const release = d.goldenWorkflow.find(t => t.step === 'issue-release');
  assert.equal(release.certificateId, 'CERT-0001');
  assert.deepEqual(release.dependsOn, ['M0002', 'M0003', 'M0007', 'M0008']);

  const bad = spawnSync(process.execPath, [entry, 'replay', 'nope'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /未知场景/);

  // 无参数默认对内置 inputs/case.json 做基线分析。
  const defaultRun = spawnSync(process.execPath, [entry], { cwd: here, encoding: 'utf8' });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.match(defaultRun.stdout, /"tool": "fringe-in-fixture-inspector"/);
});

test('CLI 持久化工作流子进程：init→冲突失败→finish→schedule→release→deps→deliver', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fringe-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const proj = join(dir, 'project.json');
  const run = (args, input) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', input });
  const init = run(['init', '--project', proj, '--case', casePath]);
  assert.equal(init.status, 0, init.stderr);

  const conflict = run(['schedule', '--project', proj, '--specimen', 'sample', '--mount', 'a1', '--zero', 'z1', '--head', 'wide', '--axes', 'x,y', '--at', '6']);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /SHARED_ZERO_SESSION_ACTIVE/);

  const fin = run(['ingest', '--project', proj, '["finish","neighbor","b1","z1",5]']);
  assert.equal(fin.status, 0, fin.stderr);

  const sched = run(['schedule', '--project', proj, '--specimen', 'sample', '--mount', 'a1', '--zero', 'z1', '--head', 'wide', '--axes', 'x,y', '--at', '6', '--order', 'precise']);
  assert.equal(sched.status, 0, sched.stderr);
  const cmdId = JSON.parse(sched.stdout).scheduled.id;

  const wideFile = join(dir, 'wide.json');
  await writeFile(wideFile, JSON.stringify(caseData.inputs.wide));
  const recv = run(['receive', '--project', proj, '--command', cmdId, '--events', wideFile]);
  assert.equal(recv.status, 0, recv.stderr);
  assert.equal(JSON.parse(recv.stdout).analysis.verdict, 'proven-pass');

  const rel = run(['release', '--project', proj, '--specimen', 'sample', '--order', 'precise']);
  assert.equal(rel.status, 0, rel.stderr);
  const certId = JSON.parse(rel.stdout).certificate.id;

  const deps = run(['deps', '--project', proj, certId]);
  assert.equal(deps.status, 0, deps.stderr);
  const depJson = JSON.parse(deps.stdout);
  assert.equal(depJson.measurements.length, 4);
  assert.deepEqual(depJson.measurements.map(m => m.raw[4]), [1, 3, 0, 2]);

  const dlv = run(['deliver', '--project', proj, '--certificate', certId, '--physical', 'sample']);
  assert.equal(dlv.status, 0, dlv.stderr);
  assert.equal(JSON.parse(dlv.stdout).delivery.station, 'dock');
});
