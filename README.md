# 干涉测台的条纹歧义与在夹复测

数值是虚拟相位刻度。wrap 可为 4 或 5。物理高度 h 的读数用模周期的余数表达。共同平移只对同 mount 有效，经 pause 零点不一定还能共享。load、detach 为实物动作，probeAck 表示命令收到。 邻台 b1 仅和主台共享零点，不共享独立 i1 的装位。副测头需要占用资源窗口；finish 前仍不能假定邻台用了新的零点。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
