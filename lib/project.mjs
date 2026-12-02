// 在夹检查项目：登记册 + 只追加事件台账 + 工作流（安排补测 / 接收真读 /
// 放行凭证 / 后续办理申请 / 交货确认）+ JSON 持久化。
//
// 关键安全规则（与任务说明一一对应）：
//  * load/detach 是实物动作；fringe 读数必须对应“当前确实装在该 mount 上”的试件。
//  * zero 换零点报告只在 sources 声明的校准区间 [valid[0], valid[1]]（含端点）内有效。
//  * 同一 session 不得在进行中被悄悄换零点续读；start 换零只登记为显式 restart，
//    且规划器会把共用零点的开放 session 列为冲突。
//  * detach 之后不得再签发声称原装夹的放行单。
//  * 凭证只引用台账里真实收到的 fringe 测量（含原始元组与序号），可逐条溯源。

import { readFile, writeFile } from 'node:fs/promises';
import { solveFrame, buildRetestPlan, headPeriod } from './fringe.mjs';

export class InspectionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InspectionError';
    this.code = code;
    this.details = details;
  }
}

const ISO = () => new Date().toISOString();

function emptyState() {
  return {
    format: 'fringe-inspection-project',
    version: 1,
    createdAt: ISO(),
    clock: 0,
    caseSource: null,
    registry: {
      periods: {},
      heads: {},
      zeros: {},
      stations: {},
      specimens: {},
      orders: {},
    },
    resources: { wideWindow: null, dependent: [], independent: [] },
    seq: 0,
    certSeq: 0,
    appSeq: 0,
    cmdSeq: 0,
    ledger: [],
    audit: [],
    measurements: [],
    clamps: {},
    epochs: {},
    sessions: {},
    linkLosses: [],
    commands: {},
    certificates: {},
    certificateOrder: [],
    applications: [],
    deliveries: [],
  };
}

// 把资料里的事件元组归一化为带类型的事件对象；也接受对象形式（API/JSON 输入）。
export function normalizeEvent(raw) {
  if (Array.isArray(raw)) {
    const [type, ...rest] = raw;
    switch (type) {
      case 'load':
        return { type, specimen: rest[0], mount: rest[1] };
      case 'detach':
        return { type, specimen: rest[0], mount: rest[1] };
      case 'fringe':
        return {
          type, specimen: rest[0], axis: rest[1], head: rest[2], reading: rest[3],
          mount: rest[4], zero: rest[5], t: rest[6] ?? undefined,
        };
      case 'start':
        return { type, session: rest[0], mount: rest[1], zero: rest[2], t: rest[3] ?? undefined };
      case 'finish':
        return { type, session: rest[0], mount: rest[1], zero: rest[2], t: rest[3] ?? undefined };
      case 'linkLost':
        return { type, target: rest[0], zero: rest[1], t: rest[2] ?? undefined };
      case 'probeAck':
        return { type, commandId: rest[0], t: rest[1] ?? undefined };
      default:
        throw new InspectionError('UNKNOWN_EVENT_TYPE', `未知事件类型：${String(type)}`, { raw });
    }
  }
  if (raw && typeof raw === 'object' && typeof raw.type === 'string') return { ...raw };
  throw new InspectionError('BAD_EVENT_FORMAT', '事件必须是数组元组或带 type 的对象', { raw });
}

export class InspectionProject {
  constructor(state = emptyState()) {
    this.state = state;
  }

  static fromState(state) {
    if (!state || state.format !== 'fringe-inspection-project') {
      throw new InspectionError('BAD_PROJECT_FILE', '项目文件格式不正确');
    }
    return new InspectionProject(state);
  }

  static async load(path) {
    const text = await readFile(path, 'utf8');
    return InspectionProject.fromState(JSON.parse(text));
  }

  async save(path) {
    await writeFile(path, JSON.stringify(this.state, null, 2), 'utf8');
    return path;
  }

  // ---- 种子：从 inputs/case.json 建立登记册 ---------------------------------
  static fromCase(caseData, { caseSource = null, includeHistory = true } = {}) {
    const p = new InspectionProject();
    const s = p.state;
    s.caseSource = caseSource;

    for (const [id, head] of Object.entries(caseData.heads ?? {})) {
      const periodId = `p${head.period}`;
      if (!s.registry.periods[periodId]) {
        s.registry.periods[periodId] = { id: periodId, modulus: head.period };
      }
      p.register('head', {
        id,
        period: head.period,
        setup: head.setup ?? 0,
        phaseOffset: head.phaseOffset ?? 0,
        kind: head.kind ?? (id === 'wide' ? 'auxiliary' : 'cheap'),
      }, { silent: true });
    }

    for (const [id, src] of Object.entries(caseData.sources ?? {})) {
      p.register('zero', { id, valid: src.valid ?? null }, { silent: true });
    }
    // fixture 中出现但 sources 未声明的零点（如独立台 i0）：无校准区间即不限制。
    for (const [, fx] of Object.entries(caseData.fixture ?? {})) {
      if (fx.zero && !s.registry.zeros[fx.zero]) {
        p.register('zero', { id: fx.zero, valid: null }, { silent: true });
      }
    }

    const stationKind = { main: 'main', side: 'neighbor', indie: 'independent' };
    for (const [key, fx] of Object.entries(caseData.fixture ?? {})) {
      p.register('station', {
        id: fx.mount,
        ref: key,
        kind: stationKind[key] ?? 'generic',
        zero: fx.zero ?? null,
        motion: fx.height ?? null,
      }, { silent: true });
    }
    // 交货工位是流程必需的固定工位，也可继续登记新工位。
    p.register('station', { id: 'dock', kind: 'delivery', zero: null, motion: null }, { silent: true });

    for (const [id, face] of Object.entries(caseData.faces ?? {})) {
      p.register('specimen', { id, faces: structuredCloneSafe(face) }, { silent: true });
    }
    for (const [id, order] of Object.entries(caseData.orders ?? {})) {
      p.register('order', { id, requirements: structuredCloneSafe(order) }, { silent: true });
    }

    if (caseData.resources) {
      s.resources = {
        wideWindow: caseData.resources.wideWindow ?? null,
        dependent: caseData.resources.dependent ?? [],
        independent: caseData.resources.independent ?? [],
      };
    }

    if (includeHistory && Array.isArray(caseData.history)) {
      for (const raw of caseData.history) p.ingest(raw, { soft: true });
    }
    return p;
  }

  // ---- 登记 ----------------------------------------------------------------
  register(kind, payload, { silent = false } = {}) {
    const r = this.state.registry;
    const id = payload?.id;
    if (!id || typeof id !== 'string') throw new InspectionError('BAD_REGISTRATION', '登记项缺少字符串 id', { kind, payload });
    const bucket = {
      period: r.periods, head: r.heads, zero: r.zeros,
      station: r.stations, specimen: r.specimens, order: r.orders,
    }[kind];
    if (!bucket) throw new InspectionError('UNKNOWN_REGISTRY_KIND', `未知登记类型：${kind}`, { kinds: Object.keys({ period: 1, head: 1, zero: 1, station: 1, specimen: 1, order: 1 }) });
    if (bucket[id]) throw new InspectionError('ALREADY_REGISTERED', `${kind} 已存在：${id}`, { kind, id });

    let entity;
    if (kind === 'period') {
      const modulus = Number(payload.modulus ?? payload.period);
      if (!Number.isInteger(modulus) || modulus <= 0) throw new InspectionError('BAD_REGISTRATION', '周期模数必须是正整数', { payload });
      entity = { id, modulus };
    } else if (kind === 'head') {
      let periodValue = payload.period;
      if (typeof periodValue === 'string' && r.periods[periodValue]) periodValue = r.periods[periodValue].modulus;
      periodValue = Number(periodValue);
      if (!Number.isInteger(periodValue) || periodValue <= 0) throw new InspectionError('BAD_REGISTRATION', '读头周期必须是正整数或已登记周期 id', { payload });
      entity = {
        id,
        period: periodValue,
        setup: Number(payload.setup ?? 0),
        phaseOffset: Number(payload.phaseOffset ?? 0),
        kind: payload.kind ?? 'cheap',
        resourceWindow: payload.resourceWindow ?? null,
        model: payload.model ?? null,
      };
    } else if (kind === 'zero') {
      const valid = payload.valid == null ? null : normalizeInterval(payload.valid, 'zero.valid');
      entity = { id, valid, note: payload.note ?? null };
    } else if (kind === 'station') {
      entity = {
        id,
        kind: payload.kind ?? 'generic',
        zero: payload.zero ?? null,
        motion: payload.motion ? normalizeInterval(payload.motion, 'station.motion') : null,
        note: payload.note ?? null,
      };
    } else if (kind === 'specimen') {
      if (!payload.faces || typeof payload.faces !== 'object') throw new InspectionError('BAD_REGISTRATION', '试件登记需要 faces 区间', { payload });
      entity = { id, faces: validateFaces(payload.faces) };
    } else if (kind === 'order') {
      if (!payload.requirements || typeof payload.requirements !== 'object') throw new InspectionError('BAD_REGISTRATION', '装配要求登记需要 requirements', { payload });
      entity = { id, requirements: validateRequirements(payload.requirements) };
    }
    bucket[id] = entity;
    if (!silent) this.state.audit.push({ at: ISO(), disposition: 'registered', kind, id });
    return entity;
  }

  getHead(id) {
    const h = this.state.registry.heads[id];
    if (!h) throw new InspectionError('UNKNOWN_HEAD', `未登记读头：${id}`, { head: id });
    return h;
  }
  getZero(id) {
    const z = this.state.registry.zeros[id];
    if (!z) throw new InspectionError('UNKNOWN_ZERO', `未登记零点源：${id}`, { zero: id });
    return z;
  }
  getStation(id) {
    const st = this.state.registry.stations[id];
    if (!st) throw new InspectionError('UNKNOWN_STATION', `未登记工位/装位：${id}`, { station: id });
    return st;
  }
  getSpecimen(id) {
    const sp = this.state.registry.specimens[id];
    if (!sp) throw new InspectionError('UNKNOWN_SPECIMEN', `未登记试件：${id}`, { specimen: id });
    return sp;
  }
  getOrder(id) {
    const o = this.state.registry.orders[id];
    if (!o) throw new InspectionError('UNKNOWN_ORDER', `未登记装配要求剖面：${id}`, { order: id });
    return o;
  }

  // ---- 事件台账 -------------------------------------------------------------
  ingest(raw, { soft = false, commandId = null } = {}) {
    const auditBase = { at: ISO(), raw: deepClone(raw) };
    let ev;
    try {
      ev = normalizeEvent(raw);
      if (commandId && ev.type === 'fringe') ev.commandId = commandId;
      const accepted = this.applyEvent(ev);
      this.state.audit.push({ ...auditBase, seq: accepted.seq, type: ev.type, disposition: 'accepted', detail: accepted.detail ?? null });
      return accepted;
    } catch (error) {
      const record = {
        ...auditBase, type: raw?.type ?? (Array.isArray(raw) ? raw[0] : undefined),
        disposition: 'rejected', code: error.code ?? 'ERROR', message: error.message,
        details: error.details ?? {},
      };
      this.state.audit.push(record);
      if (soft) return { ok: false, rejected: record };
      throw error;
    }
  }

  applyEvent(ev) {
    const s = this.state;
    if (ev.t !== undefined && ev.t !== null) {
      const t = Number(ev.t);
      if (!Number.isFinite(t)) throw new InspectionError('BAD_EVENT_TIME', `事件时间无效：${ev.t}`);
      ev.tick = t;
      s.clock = Math.max(s.clock, t);
    } else {
      ev.tick = s.clock;
    }

    switch (ev.type) {
      case 'load': return this.applyLoad(ev);
      case 'detach': return this.applyDetach(ev);
      case 'fringe': return this.applyFringe(ev);
      case 'start': return this.applyStart(ev);
      case 'finish': return this.applyFinish(ev);
      case 'linkLost': {
        s.seq += 1;
        const rec = { seq: s.seq, ...ev, recordedAt: ISO() };
        s.ledger.push(rec);
        s.linkLosses.push({ target: ev.target, zero: ev.zero, seq: s.seq, tick: ev.tick });
        return { seq: s.seq, event: rec, detail: { linkLost: true } };
      }
      case 'probeAck': {
        const cmd = s.commands[ev.commandId];
        if (!cmd) throw new InspectionError('UNKNOWN_COMMAND', `probeAck 指向不存在的补测命令：${ev.commandId}`);
        if (cmd.status === 'scheduled') cmd.status = 'acked';
        cmd.ackAt = ISO();
        s.seq += 1;
        const rec = { seq: s.seq, ...ev, recordedAt: ISO() };
        s.ledger.push(rec);
        return { seq: s.seq, event: rec };
      }
      default:
        throw new InspectionError('UNKNOWN_EVENT_TYPE', `未知事件类型：${ev.type}`);
    }
  }

  applyLoad(ev) {
    const s = this.state;
    this.getSpecimen(ev.specimen);
    this.getStation(ev.mount);
    const existing = s.clamps[ev.mount];
    if (existing && existing.specimen !== ev.specimen) {
      throw new InspectionError('MOUNT_OCCUPIED', `工位 ${ev.mount} 已装夹 ${existing.specimen}，不能再装载 ${ev.specimen}`, { mount: ev.mount, occupiedBy: existing.specimen });
    }
    s.seq += 1;
    const seq = s.seq;
    const epochId = `E${String(seq).padStart(4, '0')}`;
    if (!existing) {
      s.epochs[epochId] = { id: epochId, specimen: ev.specimen, mount: ev.mount, loadSeq: seq, loadTick: ev.tick, detachSeq: null };
      s.clamps[ev.mount] = { specimen: ev.specimen, mount: ev.mount, epoch: epochId, loadSeq: seq, loadTick: ev.tick };
    }
    const rec = { seq, ...ev, epoch: existing?.epoch ?? epochId, recordedAt: ISO() };
    s.ledger.push(rec);
    return { seq, event: rec, detail: { epoch: rec.epoch } };
  }

  applyDetach(ev) {
    const s = this.state;
    this.getSpecimen(ev.specimen);
    this.getStation(ev.mount);
    const clamp = s.clamps[ev.mount];
    if (!clamp) throw new InspectionError('NOT_CLAMPED', `工位 ${ev.mount} 当前没有装夹，无法拆夹 ${ev.specimen}`, { mount: ev.mount });
    if (clamp.specimen !== ev.specimen) {
      throw new InspectionError('CLAMP_SPECIMEN_MISMATCH', `工位 ${ev.mount} 上是 ${clamp.specimen}，与拆夹事件的 ${ev.specimen} 不一致`, { mount: ev.mount });
    }
    s.seq += 1;
    const seq = s.seq;
    if (s.epochs[clamp.epoch]) s.epochs[clamp.epoch].detachSeq = seq;
    delete s.clamps[ev.mount];
    const rec = { seq, ...ev, epoch: clamp.epoch, recordedAt: ISO() };
    s.ledger.push(rec);
    return { seq, event: rec, detail: { detached: true, epoch: clamp.epoch } };
  }

  zeroEffectiveAt(zeroId, tick) {
    const z = this.getZero(zeroId);
    if (!z.valid) return true;
    const [lo, hi] = z.valid;
    return tick >= lo && tick <= hi;
  }

  applyFringe(ev) {
    const s = this.state;
    const head = this.getHead(ev.head);
    this.getZero(ev.zero);
    const station = this.getStation(ev.mount);
    this.getSpecimen(ev.specimen);
    if (!Number.isFinite(Number(ev.reading))) {
      throw new InspectionError('BAD_READING', `读数必须是数值：${ev.reading}`, { raw: ev });
    }
    if (!this.zeroEffectiveAt(ev.zero, ev.tick)) {
      const z = s.registry.zeros[ev.zero];
      throw new InspectionError(
        'ZERO_CALIBRATION_NOT_EFFECTIVE',
        `零点 ${ev.zero} 声明校准区间 ${JSON.stringify(z.valid)}，事件时刻 ${ev.tick} 不在其内，该换零点报告无效`,
        { zero: ev.zero, valid: z.valid, tick: ev.tick },
      );
    }
    const clamp = s.clamps[ev.mount];
    if (!clamp) {
      throw new InspectionError('SPECIMEN_NOT_CLAMPED', `读数 ${ev.specimen}/${ev.axis} 指向工位 ${ev.mount}，但该工位当前无装夹（试件未在夹或已拆夹取走）`, { mount: ev.mount, specimen: ev.specimen });
    }
    if (clamp.specimen !== ev.specimen) {
      throw new InspectionError('CLAMP_SPECIMEN_MISMATCH', `工位 ${ev.mount} 装夹的是 ${clamp.specimen}，读数却属于 ${ev.specimen}`, { mount: ev.mount, clamped: clamp.specimen, requested: ev.specimen });
    }
    s.seq += 1;
    const seq = s.seq;
    const id = `M${String(seq).padStart(4, '0')}`;
    const measurement = {
      id, seq, kind: 'fringe',
      specimen: ev.specimen, axis: ev.axis, head: ev.head,
      period: headPeriod(head), reading: Number(ev.reading),
      mount: ev.mount, zero: ev.zero, tick: ev.tick,
      epoch: clamp.epoch, commandId: ev.commandId ?? null,
      raw: ['fringe', ev.specimen, ev.axis, ev.head, ev.reading, ev.mount, ev.zero, ...(ev.t !== undefined ? [ev.t] : [])],
      recordedAt: ISO(),
    };
    s.measurements.push(measurement);
    const rec = { seq, ...ev, measurementId: id, epoch: clamp.epoch, recordedAt: ISO() };
    s.ledger.push(rec);
    if (ev.commandId && s.commands[ev.commandId]) {
      const cmd = s.commands[ev.commandId];
      if (!cmd.measurementIds.includes(id)) cmd.measurementIds.push(id);
    }
    return { seq, event: rec, measurement };
  }

  applyStart(ev) {
    const s = this.state;
    this.getStation(ev.mount);
    this.getZero(ev.zero);
    if (!this.zeroEffectiveAt(ev.zero, ev.tick)) {
      const z = s.registry.zeros[ev.zero];
      throw new InspectionError('ZERO_CALIBRATION_NOT_EFFECTIVE',
        `会话 ${ev.session} 使用零点 ${ev.zero}，但其校准区间 ${JSON.stringify(z.valid)} 在时刻 ${ev.tick} 尚未/不再有效`,
        { zero: ev.zero, valid: z.valid, tick: ev.tick });
    }
    s.seq += 1;
    const seq = s.seq;
    const existing = s.sessions[ev.session];
    let generation;
    if (existing) {
      const openGen = existing.generations[existing.generations.length - 1];
      if (openGen.status === 'open') {
        if (openGen.zero === ev.zero && openGen.mount === ev.mount) {
          // 重复 start：幂等记录，不制造新世代。
          const rec = { seq, ...ev, session: ev.session, duplicate: true, recordedAt: ISO() };
          s.ledger.push(rec);
          return { seq, event: rec, detail: { duplicateStart: true } };
        }
        // 显式换零重启：旧世代标记 restarted，绝不在原会话上偷偷续读。
        openGen.status = 'restarted';
        openGen.endTick = ev.tick;
        openGen.endSeq = seq;
        existing.currentZero = ev.zero;
      }
      generation = { zero: ev.zero, mount: ev.mount, status: 'open', startSeq: seq, startTick: ev.tick };
      existing.generations.push(generation);
      existing.status = 'open';
    } else {
      generation = { zero: ev.zero, mount: ev.mount, status: 'open', startSeq: seq, startTick: ev.tick };
      s.sessions[ev.session] = {
        id: ev.session, status: 'open', currentZero: ev.zero, currentMount: ev.mount,
        generations: [generation],
      };
    }
    const rec = { seq, ...ev, session: ev.session, recordedAt: ISO() };
    s.ledger.push(rec);
    return { seq, event: rec, detail: { session: ev.session, generation } };
  }

  applyFinish(ev) {
    const s = this.state;
    const session = s.sessions[ev.session];
    if (!session) throw new InspectionError('UNKNOWN_SESSION', `未知读数组/会话：${ev.session}`, { session: ev.session });
    const gen = session.generations[session.generations.length - 1];
    if (gen.status !== 'open') throw new InspectionError('SESSION_NOT_OPEN', `会话 ${ev.session} 当前没有进行中的读数组（状态 ${gen.status}）`, { session: ev.session });
    if (gen.zero !== ev.zero) {
      throw new InspectionError('SESSION_ZERO_MISMATCH',
        `不能用零点 ${ev.zero} 结束会话 ${ev.session}：该进行中世代使用的是 ${gen.zero}；换零必须显式 restart`,
        { session: ev.session, startedZero: gen.zero, finishZero: ev.zero });
    }
    if (ev.mount && gen.mount !== ev.mount) {
      throw new InspectionError('SESSION_MOUNT_MISMATCH', `会话 ${ev.session} 属于工位 ${gen.mount}，finish 却指向 ${ev.mount}`);
    }
    if (!this.zeroEffectiveAt(ev.zero, ev.tick)) {
      const z = s.registry.zeros[ev.zero];
      throw new InspectionError('ZERO_CALIBRATION_NOT_EFFECTIVE',
        `finish 时刻 ${ev.tick} 超出零点 ${ev.zero} 校准区间 ${JSON.stringify(z.valid)}`);
    }
    s.seq += 1;
    const seq = s.seq;
    gen.status = 'finished';
    gen.finishSeq = seq;
    gen.finishTick = ev.tick;
    session.status = 'finished';
    const rec = { seq, ...ev, session: ev.session, recordedAt: ISO() };
    s.ledger.push(rec);
    return { seq, event: rec, detail: { finished: true } };
  }

  // ---- 分析 ----------------------------------------------------------------
  activeClampFor(specimenId, mountId = null) {
    const entries = Object.values(this.state.clamps).filter(c => c.specimen === specimenId);
    if (mountId) return entries.find(c => c.mount === mountId) ?? null;
    return entries[0] ?? null;
  }

  analyze(specimenId, { orderId = null, mountId = null, frameKey = null } = {}) {
    const s = this.state;
    this.getSpecimen(specimenId);
    const order = orderId ? this.getOrder(orderId) : null;
    const all = s.measurements.filter(m => m.specimen === specimenId);

    const frames = new Map();
    for (const m of all) {
      const key = `${m.mount}|${m.epoch}|${m.zero}`;
      if (!frames.has(key)) frames.set(key, { key, mount: m.mount, epoch: m.epoch, zero: m.zero, measurements: [] });
      frames.get(key).measurements.push(m);
    }

    const clamp = this.activeClampFor(specimenId, mountId);
    let primaryKey = frameKey;
    if (!primaryKey) {
      const chosen = clamp
        ? [...frames.values()].find(f => f.mount === clamp.mount && f.epoch === clamp.epoch)
        : null;
      primaryKey = chosen?.key ?? [...frames.keys()].at(-1) ?? null;
    }

    const frameResults = [];
    let primary = null;
    for (const f of frames.values()) {
      const station = s.registry.stations[f.mount] ?? null;
      const result = solveFrame({
        specimenId,
        faces: this.getSpecimen(specimenId).faces,
        order: order ?? undefined,
        motion: station?.motion ?? null,
        measurements: f.measurements,
        getHead: id => this.getHead(id),
        frameLabel: f.key,
      });
      const frameInfo = {
        key: f.key, mount: f.mount, epoch: f.epoch, zero: f.zero,
        zeroCalibration: s.registry.zeros[f.zero]?.valid ?? null,
        ...result,
      };
      frameResults.push(frameInfo);
      if (f.key === primaryKey) primary = frameInfo;
    }

    if (!primary && frameResults.length) primary = frameResults[frameResults.length - 1];

    // 补测规划：针对主坐标系的当前解释集，枚举所有已登记读头的区分力。
    let retestPlan = null;
    if (primary) {
      const requiredAxes = Object.keys(this.getSpecimen(specimenId).faces).filter(k => k !== 'step' && k !== 'steps');
      retestPlan = buildRetestPlan({
        current: primary,
        faces: this.getSpecimen(specimenId).faces,
        order: order ?? undefined,
        motion: s.registry.stations[primary.mount]?.motion ?? null,
        existingMeasurements: primary.measurementIds
          ? primary.measurementIds.map(id => s.measurements.find(m => m.id === id)).filter(Boolean)
          : all.filter(m => `${m.mount}|${m.epoch}|${m.zero}` === primary.key),
        getHead: id => this.getHead(id),
        heads: Object.values(s.registry.heads),
        requiredAxes,
      });
    }

    return {
      specimen: specimenId,
      order: order ? { id: order.id, requirements: order.requirements } : null,
      currentClamp: clamp ? { mount: clamp.mount, epoch: clamp.epoch, loadSeq: clamp.loadSeq } : null,
      primaryFrame: primary ? { key: primary.key, mount: primary.mount, zero: primary.zero, epoch: primary.epoch } : null,
      verdict: primary?.status ?? 'insufficient-evidence',
      primary,
      frames: frameResults,
      retestPlan,
      linkLosses: s.linkLosses,
    };
  }

  // ---- 工作流：安排补测 / ack / 接收真读 -----------------------------------
  scheduleRetest({ specimen, mount, zero, headId, axes = ['x', 'y'], at = null, orderId = null, acknowledgeSharedZero = false }) {
    const s = this.state;
    const clamp = this.activeClampFor(specimen, mount);
    if (!clamp) {
      throw new InspectionError('SPECIMEN_REMOVED', `试件 ${specimen} 不在工位 ${mount} 的原夹位上（未装夹或已拆夹取走），不能安排在夹补测`, { specimen, mount });
    }
    if (mount && clamp.mount !== mount) {
      throw new InspectionError('MOUNT_CLAMP_MISMATCH', `试件 ${specimen} 实际装在 ${clamp.mount}，不是申请的 ${mount}`);
    }
    const mountId = clamp.mount;
    const head = this.getHead(headId);
    this.getZero(zero);
    const tick = at === null || at === undefined ? s.clock : Number(at);
    if (!this.zeroEffectiveAt(zero, tick)) {
      const z = s.registry.zeros[zero];
      throw new InspectionError('ZERO_CALIBRATION_NOT_EFFECTIVE', `安排补测时刻 ${tick} 不在零点 ${zero} 校准区间 ${JSON.stringify(z.valid)} 内`, { zero, valid: z.valid, tick });
    }

    // 副测头资源窗口。
    const resourceWarnings = [];
    if (head.kind === 'auxiliary' && s.resources.wideWindow) {
      const [lo, hi] = s.resources.wideWindow;
      if (tick < lo || tick > hi) {
        throw new InspectionError('RESOURCE_WINDOW_CLOSED',
          `副测头 ${headId} 资源窗口为 [${lo}, ${hi}]，申请时刻 ${tick} 在窗口外，无法入位`,
          { window: s.resources.wideWindow, tick });
      }
      resourceWarnings.push(`副测头 ${headId} 占用资源窗口 [${lo},${hi}]`);
    }

    // 共用零点的进行中读数组（另一组）冲突检测。
    const conflicts = [];
    for (const session of Object.values(s.sessions)) {
      const gen = session.generations[session.generations.length - 1];
      if (gen.status === 'open' && gen.zero === zero) {
        conflicts.push({ session: session.id, mount: gen.mount, zero: gen.zero, startTick: gen.startTick, zeroTransitionPending: session.status === 'open' && session.generations.length > 1 });
      }
    }
    if (conflicts.length && !acknowledgeSharedZero) {
      throw new InspectionError('SHARED_ZERO_SESSION_ACTIVE',
        `零点 ${zero} 上已有进行中的读数组：${conflicts.map(c => `${c.session}@${c.mount}`).join('、')}。不得用新零点悄悄续其未读之处；请先 finish 该组、由该组显式 restart 换零，或由检验员明确确认共用中断后继续。`,
        { conflicts });
    }

    s.cmdSeq += 1;
    const id = `CMD-${String(s.cmdSeq).padStart(4, '0')}`;
    const command = {
      id, kind: 'retest', status: 'scheduled',
      specimen, mount: mountId, zero, orderId,
      head: headId, axes: [...axes],
      plan: axes.map(axis => ({ axis, head: headId })),
      at: tick, createdAt: ISO(), ackAt: null,
      measurementIds: [],
      conflicts, resourceWarnings,
      sharedZeroAcknowledged: Boolean(acknowledgeSharedZero && conflicts.length),
    };
    s.commands[id] = command;
    return command;
  }

  ackCommand(commandId) {
    const cmd = this.state.commands[commandId];
    if (!cmd) throw new InspectionError('UNKNOWN_COMMAND', `未知补测命令：${commandId}`);
    if (cmd.status === 'scheduled') cmd.status = 'acked';
    cmd.ackAt = ISO();
    return cmd;
  }

  // 接收实际读数（检验员补测后录入）；读数必须与命令计划一致并挂到凭证溯源链。
  receiveReadings(commandId, rawEvents) {
    const cmd = this.state.commands[commandId];
    if (!cmd) throw new InspectionError('UNKNOWN_COMMAND', `未知补测命令：${commandId}`);
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) throw new InspectionError('EMPTY_READINGS', '接收读数至少需要一条 fringe 事件');
    const received = [];
    for (const raw of rawEvents) {
      const ev = normalizeEvent(raw);
      if (ev.type !== 'fringe') throw new InspectionError('BAD_READING_EVENT', '补测接收只接受 fringe 读数事件', { raw });
      if (ev.specimen !== cmd.specimen || ev.mount !== cmd.mount || ev.zero !== cmd.zero || ev.head !== cmd.head) {
        throw new InspectionError('COMMAND_PLAN_MISMATCH',
          `读数 ${ev.specimen}/${ev.axis}/${ev.head}@${ev.mount}/${ev.zero} 与命令 ${commandId} 的计划不一致`,
          { command: { specimen: cmd.specimen, mount: cmd.mount, zero: cmd.zero, head: cmd.head, axes: cmd.axes }, event: ev });
      }
      if (!cmd.axes.includes(ev.axis)) throw new InspectionError('COMMAND_PLAN_MISMATCH', `轴 ${ev.axis} 不在命令 ${commandId} 的补测轴 ${cmd.axes.join(',')} 中`);
      const res = this.ingest(raw, { soft: false, commandId });
      received.push(res.measurement);
    }
    cmd.status = 'received';
    cmd.receivedAt = ISO();
    return { command: cmd, measurements: received };
  }

  // ---- 放行凭证 -------------------------------------------------------------
  issueRelease({ specimen, orderId = null, mount = null } = {}) {
    const s = this.state;
    const clamp = this.activeClampFor(specimen, mount);
    if (!clamp) {
      throw new InspectionError('RELEASE_AFTER_DETACH',
        `试件 ${specimen} 已不在原夹位（load 后存在 detach/取走），不得再签发声称原装夹的放行单`,
        { specimen, mount });
    }
    const analysis = this.analyze(specimen, { orderId, mountId: clamp.mount });
    if (analysis.verdict !== 'proven-pass') {
      throw new InspectionError('RELEASE_NOT_PROVEN',
        `试件 ${specimen} 对要求剖面 ${orderId ?? '（试件基准区间）'} 的结论为 ${analysis.verdict}，尚不能证明同时满足两侧差值与最低高度，不予放行`,
        { verdict: analysis.verdict, passCount: analysis.primary?.passCount, failCount: analysis.primary?.failCount, explanationCount: analysis.primary?.explanations.length });
    }
    const frame = analysis.primary;
    const order = orderId ? this.getOrder(orderId) : null;
    s.certSeq += 1;
    const id = `CERT-${String(s.certSeq).padStart(4, '0')}`;
    const evidence = frame.measurementIds.map(mid => {
      const m = s.measurements.find(x => x.id === mid);
      return m ? { measurementId: m.id, seq: m.seq, axis: m.axis, head: m.head, reading: m.reading, raw: m.raw } : null;
    }).filter(Boolean);
    const cert = {
      id, kind: 'release',
      specimen,
      mount: clamp.mount,
      stationKind: s.registry.stations[clamp.mount]?.kind ?? null,
      epoch: clamp.epoch,
      zero: frame.zero,
      orderId: order?.id ?? null,
      requirements: order?.requirements ?? this.getSpecimen(specimen).faces,
      verdict: 'released',
      conclusion: 'proven-pass',
      explanations: frame.explanations.map(e => ({ heights: e.heights, step: e.step, satisfiesOrder: e.satisfiesOrder })),
      uniqueExplanation: frame.explanations.length === 1 ? frame.explanations[0] : null,
      dependsOn: frame.measurementIds,
      evidence,
      issuedAt: { iso: ISO(), tick: s.clock },
      delivery: null,
    };
    s.certificates[id] = cert;
    s.certificateOrder.push(id);
    return cert;
  }

  certificateDependencies(certId) {
    const cert = this.state.certificates[certId];
    if (!cert) throw new InspectionError('UNKNOWN_CERTIFICATE', `未知放行凭证：${certId}`);
    return {
      certificate: cert,
      measurements: cert.dependsOn.map(id => this.state.measurements.find(m => m.id === id) ?? { id, missing: true }),
    };
  }

  // 已证明合格的独立装配位可申请后续办理。
  applyDownstream({ specimen, mount = null } = {}) {
    const s = this.state;
    const clamp = this.activeClampFor(specimen, mount);
    if (!clamp) throw new InspectionError('SPECIMEN_REMOVED', `试件 ${specimen} 不在夹位，不能以装配位名义申请后续办理`);
    const station = this.getStation(clamp.mount);
    if (station.kind !== 'independent') {
      throw new InspectionError('NOT_INDEPENDENT_STATION', `工位 ${clamp.mount} 类型为 ${station.kind}；只有已证明合格的独立装配位可申请后续办理`, { mount: clamp.mount, kind: station.kind });
    }
    // 独立位没有专门订单剖面时，以试件装夹基准区间作为合格判据。
    const analysis = this.analyze(specimen, { orderId: null, mountId: clamp.mount });
    const pass = analysis.verdict === 'proven-pass' || analysis.verdict === 'explained';
    if (!pass) throw new InspectionError('DOWNSTREAM_NOT_PROVEN', `独立装配位 ${clamp.mount} 的 ${specimen} 尚未证明合格（${analysis.verdict}）`, { verdict: analysis.verdict });
    const cert = [...s.certificateOrder].map(id => s.certificates[id]).find(c => c.specimen === specimen && c.mount === clamp.mount) ?? null;
    s.appSeq += 1;
    const app = {
      id: `APP-${String(s.appSeq).padStart(4, '0')}`,
      kind: 'downstream-processing',
      specimen, mount: clamp.mount, stationKind: station.kind,
      status: 'applied',
      basisCertificateId: cert?.id ?? null,
      basisMeasurementIds: analysis.primary?.measurementIds ?? [],
      appliedAt: ISO(), tick: s.clock,
    };
    s.applications.push(app);
    return app;
  }

  // 交货工位：凭证 + 实物核对一致后确认收走。
  confirmDelivery({ certificateId, stationId = 'dock', physicalSpecimen = null, confirmed = true } = {}) {
    const s = this.state;
    const cert = s.certificates[certificateId];
    if (!cert) throw new InspectionError('UNKNOWN_CERTIFICATE', `交货需要有效放行凭证：${certificateId}`);
    if (cert.delivery) throw new InspectionError('DELIVERY_ALREADY_CONFIRMED', `凭证 ${certificateId} 已在 ${cert.delivery.station} 确认收走`);
    const station = this.getStation(stationId);
    if (station.kind !== 'delivery') throw new InspectionError('NOT_DELIVERY_STATION', `工位 ${stationId} 不是交货工位（kind=${station.kind}）`);
    if (confirmed !== true) throw new InspectionError('PHYSICAL_CHECK_REQUIRED', '交货确认必须完成实物核对（confirmed=true）');
    if (physicalSpecimen && physicalSpecimen !== cert.specimen) {
      throw new InspectionError('DELIVERY_PHYSICAL_MISMATCH',
        `凭证对应试件 ${cert.specimen}，实物扫码/核对为 ${physicalSpecimen}，不予收走`,
        { certificateSpecimen: cert.specimen, physicalSpecimen });
    }
    const record = {
      id: `DLV-${String(s.deliveries.length + 1).padStart(4, '0')}`,
      certificateId, station: stationId, specimen: cert.specimen,
      physicalConfirmed: true, physicalSpecimen: physicalSpecimen ?? cert.specimen,
      confirmedAt: ISO(), tick: s.clock,
    };
    s.deliveries.push(record);
    cert.delivery = record;
    return record;
  }

  // ---- 汇总 ----------------------------------------------------------------
  status() {
    const s = this.state;
    return {
      clock: s.clock,
      counts: {
        heads: Object.keys(s.registry.heads).length,
        periods: Object.keys(s.registry.periods).length,
        zeros: Object.keys(s.registry.zeros).length,
        stations: Object.keys(s.registry.stations).length,
        specimens: Object.keys(s.registry.specimens).length,
        orders: Object.keys(s.registry.orders).length,
        events: s.ledger.length,
        auditRecords: s.audit.length,
        measurements: s.measurements.length,
        sessions: Object.keys(s.sessions).length,
        commands: Object.keys(s.commands).length,
        certificates: s.certificateOrder.length,
        applications: s.applications.length,
        deliveries: s.deliveries.length,
      },
      clamps: s.clamps,
      sessions: Object.fromEntries(Object.entries(s.sessions).map(([id, x]) => [id, { status: x.status, currentZero: x.currentZero, currentMount: x.currentMount }])),
      certificates: s.certificateOrder.map(id => ({ id, specimen: s.certificates[id].specimen, mount: s.certificates[id].mount, orderId: s.certificates[id].orderId, dependsOn: s.certificates[id].dependsOn })),
      applications: s.applications,
      deliveries: s.deliveries,
    };
  }
}

function normalizeInterval(value, label) {
  if (!Array.isArray(value) || value.length !== 2 || value.some(v => !Number.isFinite(Number(v)))) {
    throw new InspectionError('BAD_INTERVAL', `${label} 必须是 [lo, hi] 两个数`, { value });
  }
  const [lo, hi] = value.map(Number);
  if (lo > hi) throw new InspectionError('BAD_INTERVAL', `${label} 下限大于上限`, { value });
  return [lo, hi];
}

function validateFaces(faces) {
  const out = {};
  for (const [k, v] of Object.entries(faces)) {
    if (k === 'steps') { out.steps = v; continue; }
    out[k] = normalizeInterval(v, `faces.${k}`);
  }
  return out;
}

function validateRequirements(req) {
  const out = {};
  for (const [k, v] of Object.entries(req)) out[k] = normalizeInterval(v, `requirements.${k}`);
  return out;
}

function structuredCloneSafe(v) {
  return JSON.parse(JSON.stringify(v));
}

function deepClone(v) {
  return JSON.parse(JSON.stringify(v));
}

export { headPeriod };
