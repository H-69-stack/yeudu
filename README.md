# 文献阅读系统

本地多库文献管理与双语阅读工作台（监听 `http://127.0.0.1:7317/`），把 `D:\A-knowledge\` 下 **12 个独立专题库**（按 4 大研究板块分组，当前已入库 4,001 条 + 3 个待扩充新库空槽）汇入统一 Web 界面，支持跨库检索、CSV 未同步提示、年份与完备度快捷筛选、PDF 自动/安全取回、双语对照翻译、AI 精排、内容简介、Crossref + OpenAlex 双源被引精选/最新视图及研究编排。

> 面向使用者：[`docs/使用说明.md`](docs/使用说明.md) ｜ 面向下游分类/扩充 Agent：[`docs/文献分类与扩充任务提示词.md`](docs/文献分类与扩充任务提示词.md) ｜ 开发接口与数据库：[`app/README.md`](app/README.md)

## 快速开始

- **启动服务**：双击 [`启动.cmd`](启动.cmd)（自动清理旧 7317 进程、后台静默启动并打开 `http://127.0.0.1:7317/`）
- **停止服务**：双击 [`停止.cmd`](停止.cmd)
- **前置环境**：Windows 10/11、Node.js `>= 22.5`（内置 `node:sqlite`，无需额外安装数据库）

常用命令（在 `app\` 目录下执行）：

```powershell
cd D:\A-knowledge\文献阅读系统\app
npm test              # 运行单元测试（零外网）
npm start             # 前台启动服务（排查用）
npm run import:dry    # 预览 9 库 CSV 变更（不写库）
npm run import        # 合并导入 9 库 CSV
npm run enrich:dry    # 预览 DOI/arXiv 补全
npm run intro:dry     # 预览中文内容简介生成
npm run metrics       # Crossref + OpenAlex 双源抓取被引（含纯 arXiv 论文）并重算精选分
```

## 目录结构

```text
文献阅读系统/
├── 启动.cmd                 # 一键后台启动服务并打开浏览器
├── 停止.cmd                 # 停止 7317 端口服务
├── README.md                # 本文件（项目导航）
├── app/                     # Web 工作台本体（原 03-code/）
│   ├── server/              # Express 后端、SQLite 迁移、下载/解析/翻译/对话工具
│   ├── web/                 # 前端页面与静态资源（总览/详情/阅读器/论文库/研究中心/设置）
│   ├── skills/              # 内置研究技能（citation-audit / literature-review / paper-deep-read）
│   ├── userscript/          # 油猴脚本 lit-uploader.user.js 及测试
│   ├── scripts/             # 辅助维护脚本
│   ├── preview/             # 版式预览产物
│   ├── config.local.json    # 本地运行配置（不含密钥）
│   ├── README.md            # 开发与 API 说明
│   ├── FREEZE.md            # 版本冻结记录
│   ├── STATUS.md            # 阶段状态记录
│   ├── data/                # 运行时数据库 app.db、密钥 secret.json、备份、日志（gitignored）
│   └── storage/             # 本地 PDF 文件（pdfs/）、inbox/、tmp/（gitignored）
├── extension/               # Chrome/Edge MV3 扩展「文献 PDF 安全取回」（原 06-extension/）
├── docs/
│   ├── 使用说明.md          # 面向使用者的完整手册
│   ├── 文献分类与扩充任务提示词.md # 交给下游 Agent 做 12 库重分类与 3 新库扩充的完整提示词
│   ├── design/              # 架构设计文档、多模态与视觉通道设计、说明配图（原 02-design/）
│   └── review/              # 优化清单、评审记录与验收截图（原 05-review/）
└── tests/                   # 独立测试与探针脚本（原 04-test/）
    ├── extension-harness/   # 扩展本地联调靶场
    ├── scripts-independent/ # 独立验收脚本（v1–v8）
    └── app-scripts/         # 从 app/ 归并的 E2E 与查库脚本
```

## 多库数据源（4 大研究板块 · 12 库）

系统默认将 `app\` 的上两级目录（即 `D:\A-knowledge\`）作为多库清单根目录（可通过 `app/config.local.json` 的 `libraries.rootDir` 覆盖），各库 CSV 仍保留在各自的专题目录中，详见 [`app/server/libraries.js`](app/server/libraries.js)：

- **核心方法与理论**：`sp`（信号处理）、`ml`（机器学习）、`dl`（深度学习与神经网络）、`algo`（人工智能算法 · 新建待扩充）
- **压缩、量化与边缘**：`quant`（量化与量化推理 · 新建待扩充）、`light`（轻量化与边缘部署）
- **大模型与智能体**：`llm`（大模型基础与推理 · 新建待扩充）、`aiagent`（AI Agent）、`agentwf`（Agent 工作流优化）
- **应用领域 · PHM 与带电摩擦副**：`fd`（故障诊断）、`ring`（导电滚环故障诊断）、`roll`（滚环故障诊断）

若任意库的 CSV 行数与数据库不一致，侧栏与总览页会自动显示同步徽标并引导前往设置页一键同步。
