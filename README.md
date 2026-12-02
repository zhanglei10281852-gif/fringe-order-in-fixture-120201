# 干涉测台的条纹歧义与在夹复测

数值是虚拟相位刻度。wrap 可为 4 或 5。物理高度 h 的读数用模周期的余数表达。共同平移只对同 mount 有效，经 pause 零点不一定还能共享。load、detach 为实物动作，probeAck 表示命令收到。 邻台 b1 仅和主台共享零点，不共享独立 i1 的装位。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

---

## 在夹检查工具 `inspect-tool.mjs`

在 `inspect-inputs.mjs`（资料格式入口）之外，本仓库实现了完整的在夹干涉检查工具：

- `lib/fringe.mjs`：条纹同余与**共同解释枚举**（纯函数）。
- `lib/project.mjs`：登记册、只追加事件台账、装夹/零点/会话状态机、补测命令、放行凭证与溯源、后续办理申请、交货确认、JSON 持久化。
- `lib/scenario.mjs`：回放 `inputs.case.json` 的 `inputs.*` 脚本与端到端黄金流程。
- `lib/cli.mjs` + `inspect-tool.mjs`：命令行入口（所有命令输出 JSON）。
- `fringe.test.mjs`、`project.test.mjs`：21 条领域与工作流测试（连同资料入口测试共 24 条，`npm test` 全绿）。

无外部依赖，仅使用 Node 22 内置模块。

### 1. 测量模型与“仍有可能的共同解释”

虚拟相位刻度为整数。读头 `h` 周期 `P`（short=4、wide=5），报告读数 `r` 满足

```
r = mod(h - phaseOffset, P)        # 本资料 phaseOffset=0，即 README 所述“读数用模周期余数表达”
```

`heads.*.setup`（wide=2）是读头装定/入位参数，参与资源与安排展示；若登记新读头时声明 `--phase-offset`，求解器会启用偏置定律 `h ≡ r + phaseOffset (mod P)`。

一个**坐标系（frame）** = `mount + 装夹 epoch（一次 load 到 detach）+ zero`。同一坐标系内：

1. 每根轴的候选高度 = 试件 `faces` 装夹基准区间 ∩ 工位运动界 `motion` ∩ 该轴全部读数的同余格点交集。
   不同实际周期（4 与 5）做跨周期交集/CRT 式消歧；**不做“就近取周期”**，整周期阶次 `k` 全部保留在解释的 `orders` 中。
2. 两侧联合解释还要满足接缝跳变区间 `faces.step`（资料约定 `step = h_y - h_x`，如 sample 为 [2,6]）。
3. 对装配要求剖面 `orders.*`（precise/sparse，可登记新剖面）逐条判定。

结论状态：

| 状态 | 含义 |
| --- | --- |
| `proven-pass` | 所有幸存共同解释都满足要求 → 可签发放行 |
| `proven-fail` | 没有任何幸存解释满足 → 判定不合格 |
| `ambiguous` | 部分解释满足、部分不满足 → 必须补测 |
| `inconsistent` | 证据与基准/周期/运动界矛盾（如零点未对齐） |
| `insufficient-evidence` | 没有读数 |

**本案例基线（仅 short 一对读数）**得到三个共同解释：

```
( x=1, y=3, step=2 )  ✗ precise  x∉[4,6], y∉[6,8]
( x=1, y=7, step=6 )  ✗ precise  x 越界（整周期跳变被保留，未被就近合并抹掉）
( x=5, y=7, step=2 )  ✓ precise  x∈[4,6], y∈[6,8], step∈[2,3]
```

因此只看每侧候选范围无法证明联合合格（3 个解释里只有 1 个合格）。加入 `inputs.wide` 的 P=5 读数 `x=0,y=2` 后：

```
x: {1,5,9} ∩ {0,5} = {5}； y: {3,7} ∩ {2,7} = {7}； step: {2,6}∩{2} = {2}
→ 唯一解释 (5,7,2) → proven-pass，放行凭证依赖 M0002/M0003/M0006/M0007（黄金流程中为 M0002/M0003/M0007/M0008）四条真测。
```

### 2. 补测区分力规划

`analyze` 与 `buildRetestPlan` 对每个已登记读头、每根轴（及成对 campaign）枚举当前全部解释预测的可能读数，并对每种可能实读重跑求解：

- **wide 成对（P=5）**：预测向量 `(1,3)→proven-fail`、`(1,2)→proven-fail`、`(0,2)→proven-pass`，每种实读都终结歧义 → `discriminating=true, uniformlyConclusive=true`，排序第一。
- **wide 单 x**：`r=1→proven-fail`、`r=0→proven-pass`，也可独立出证。
- **short 同周期原位重复**：预测读数只有原值，解释集不变 → `discriminating=false, repeatsExisting=true`，对应“短周期法能快速补边缘点，却未必分清整周期跳变”。

### 3. 工作流规则（与任务要求逐条对应）

- **实物动作**：`load [specimen,mount]` / `detach [specimen,mount]` 维护当前装夹；fringe 读数必须落在该 mount 当前装夹的试件上，否则 `SPECIMEN_NOT_CLAMPED` / `CLAMP_SPECIMEN_MISMATCH`。
- **换零点校准时效**：零点源 `sources.z` 带声明校准区间 `valid:[from,to]`；任何带时刻 `t`（无时刻用项目逻辑钟）的事件必须落在区间内（含端点），否则 `ZERO_CALIBRATION_NOT_EFFECTIVE`。`wrongZero`（wide 读数挂 z2，时刻 0 < 10）被拒绝且不进入证据；`start neighbor b1 z2 10` 合法。
- **共用零点冲突**：`start/finish` 维护读数组世代；进行中会话换零只登记为显式 `restarted` 世代，绝不在原会话上偷偷续读；`finish` 必须用该世代同一零点，否则 `SESSION_ZERO_MISMATCH`。安排同零补测时若存在开放会话（基线即 `neighbor@b1/z1`），抛 `SHARED_ZERO_SESSION_ACTIVE`，要求先正当 `finish`（`inputs.neighborFinish`，t=5 在 z1 [0,9] 内）、由该组显式 restart，或 `--confirm-shared-zero` 留下协调确认。
- **副测头资源窗口**：auxiliary 读头（wide）安排时刻必须落在 `resources.wideWindow=[3,6]`，否则 `RESOURCE_WINDOW_CLOSED`。
- **拆夹后禁止放行**：`detach` 后 `issueRelease` 抛 `RELEASE_AFTER_DETACH`，`scheduleRetest` 抛 `SPECIMEN_REMOVED`，之后的读数被拒。
- **凭证与溯源**：`release` 仅在 `proven-pass` 时签发 `CERT-xxxx`，快照要求、唯一/全部解释与 `dependsOn` 测量 id；`deps <certId>` 返回每条真测的序号、轴、读头、读数与原始元组。台账只追加，项目可 JSON 持久化往返。
- **独立装配位后续办理**：`other` 在 `i1`（kind=independent，不与主台共享装位；零点 i0 无校准区间限制）经 `otherComplete`（load + x/y=2/short）得到唯一解释 `(2,2,0)`，`apply-next` 生成 `APP-xxxx`，引用测量 M0002/M0003；对 main/neighbor 工位申请会被 `NOT_INDEPENDENT_STATION` 拒绝。
- **交货确认**：`deliver` 必须给出有效凭证、交货工位（seed `dock`，kind=delivery）与实物试件一致（`physicalSpecimen`），否则 `DELIVERY_PHYSICAL_MISMATCH`；重复确认 `DELIVERY_ALREADY_CONFIRMED`。

### 4. 命令手册

```sh
# 基线分析（默认内置 inputs/case.json；也可传 case.json 或资料目录）
node inspect-tool.mjs analyze [path] [--order precise]
node inspect-tool.mjs analyze --project project.json --specimen sample --order precise

# 回放 inputs.* 命名脚本（在“已载入 history 的全新项目”上）
node inspect-tool.mjs replay wide
node inspect-tool.mjs replay wrongZero
node inspect-tool.mjs replay remove
node inspect-tool.mjs replay other
node inspect-tool.mjs replay neighborFinish
node inspect-tool.mjs replay neighborRestart
node inspect-tool.mjs replay otherComplete
node inspect-tool.mjs replay-all            # 七个场景的汇总

# 端到端黄金流程（finish 邻台 → 安排 wide@6 → ack → 接收 wide 读数
# → 唯一合格 (5,7) → CERT-0001 依赖四条真测 → dock 凭证+实物交货）
node inspect-tool.mjs demo
node inspect-tool.mjs independent         # other@i1 合格 + 后续办理申请

# 资料格式入口（等价于 inspect-inputs.mjs）
node inspect-tool.mjs check [inputs-dir]

# 持久化项目工作流
node inspect-tool.mjs init --project project.json [--case inputs/case.json] [--no-history]
node inspect-tool.mjs status --project project.json
node inspect-tool.mjs register period  p3 --modulus 3 --project project.json
node inspect-tool.mjs register head    ultra --period 3 --setup 1 --kind auxiliary --project project.json
node inspect-tool.mjs register zero    z3 --valid 21,30 --project project.json
node inspect-tool.mjs register station s9 --kind main --zero z2 --motion 10,20 --project project.json
node inspect-tool.mjs register specimen widget --range x=10,20 --range y=10,20 --range step=0,2 --project project.json
node inspect-tool.mjs register order   tight --requirement x=12,18 --requirement y=12,18 --requirement step=0,1 --project project.json

node inspect-tool.mjs ingest --project project.json '["load","sample","a1"]'
node inspect-tool.mjs schedule --project project.json --specimen sample --mount a1 \
  --zero z1 --head wide --axes x,y --at 6 --order precise
node inspect-tool.mjs ack     --project project.json CMD-0001
node inspect-tool.mjs receive --project project.json --command CMD-0001 --events wide.json
node inspect-tool.mjs release --project project.json --specimen sample --order precise
node inspect-tool.mjs certificates --project project.json
node inspect-tool.mjs deps        --project project.json CERT-0001
node inspect-tool.mjs apply-next  --project project.json --specimen other --mount i1
node inspect-tool.mjs deliver     --project project.json --certificate CERT-0001 --station dock --physical sample
```

所有成功命令向 stdout 输出 JSON；业务规则失败输出 `错误[CODE] 消息` 与 details 到 stderr，退出码 1。

`package.json` 同时提供 `npm run analyze|demo|replay|check-inputs` 与 bin `inspect-fixture`。

### 5. 库 API

```js
import { InspectionProject } from './inspect.mjs';
import { solveFrame, buildRetestPlan } from './lib/fringe.mjs';
import { evaluateScenario, runGoldenWorkflow } from './lib/scenario.mjs';

const project = InspectionProject.fromCase(caseData);   // 含 history
const report = project.analyze('sample', { orderId: 'precise' });
// report.verdict / report.primary.explanations / report.retestPlan
const cert = project.issueRelease({ specimen: 'sample', orderId: 'precise' });
await project.save('project.json');
```

`inspect.mjs` 是库别名入口；`lib/fringe.mjs` 为无 IO 纯推理，可直接对自定义读数序列调用 `solveFrame` / `evaluateCandidate`。

### 6. 场景脚本对照（`inputs`）

| 脚本 | 回放预期 |
| --- | --- |
| `wide` | 两条 P=5 读数接受；sample/precise 收敛唯一 `(5,7,2)` → proven-pass，可签发四测溯源凭证 |
| `wrongZero` | z2 读数因校准未生效被拒（`ZERO_CALIBRATION_NOT_EFFECTIVE`）；结论仍 ambiguous，不能放行 |
| `remove` | detach 接受；此后 release/schedule/fringe 分别被 `RELEASE_AFTER_DETACH`/`SPECIMEN_REMOVED`/`SPECIMEN_NOT_CLAMPED` 阻止 |
| `other` | other 未在 i1 装夹，读数 `SPECIMEN_NOT_CLAMPED` |
| `otherComplete` | load+双读数 → other 唯一 `(2,2,0)`；独立位可 `apply-next` |
| `neighborFinish` | 用同一 z1 在 t=5 正当结束开放会话 |
| `neighborRestart` | 显式以 z2@10（校准起点）开启新世代，旧世代标 restarted |

测试见 `fringe.test.mjs`（数学与规划）与 `project.test.mjs`（规则、持久化、CLI 子进程与完整工作流）。
