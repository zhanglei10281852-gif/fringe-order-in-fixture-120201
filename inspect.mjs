// 库入口别名：既可以 `node inspect.mjs <command>` 运行 CLI，
// 也可以 `import { InspectionProject } from './inspect.mjs'` 使用库 API。
export { InspectionProject, InspectionError, normalizeEvent } from './lib/project.mjs';
export { solveFrame, buildRetestPlan, evaluateCandidate, mod, remainderCandidates } from './lib/fringe.mjs';
export { loadCase, evaluateScenario, runGoldenWorkflow, runIndependentWorkflow, SCENARIO_NAMES } from './lib/scenario.mjs';
export { runCli, parseArgs, TOOL_NAME } from './lib/cli.mjs';
import './lib/cli.mjs';
