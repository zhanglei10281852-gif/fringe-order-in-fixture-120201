#!/usr/bin/env node
// 在夹干涉检查工具入口。
//   node inspect-tool.mjs analyze [inputs/case.json] [--order precise]
//   node inspect-tool.mjs replay <wide|wrongZero|remove|other|neighborFinish|neighborRestart|otherComplete>
//   node inspect-tool.mjs demo
//   node inspect-tool.mjs init --project project.json
// 完整命令见 README.md 与 lib/cli.mjs。
import './lib/cli.mjs';
