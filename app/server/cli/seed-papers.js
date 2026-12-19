#!/usr/bin/env node
/**
 * 论文库种子（v14）：把 5 个「研究中心」一次建成 —— 1 篇基座 + 3 篇拼接件 + 20 篇学习清单 + 8 个研究步骤。
 *
 * 用法：
 *   node server/cli/seed-papers.js                 # dry-run：只打印计划，不写库
 *   node server/cli/seed-papers.js --mode=merge    # 真正写库（可重复执行）
 *   node server/cli/seed-papers.js --json          # 机器可读
 *
 * 设计口径（对应用户 2026-11-17 的答复）：
 *   - 一个研究中心 = 1 篇基座（2023 年后，越新越好）+ 多篇拼接件（优先 2025 后）
 *     + 学习清单（必读 5 + 延伸 15）；论文要新、要好，拼接件是「拿它的方法补我的缺口」。
 *   - role 键沿用 core/method/baseline/context（paper_items.role 有 CHECK 约束），
 *     但语义与标签已改成：core 基座论文 / method 拼接件 / baseline 学习清单·必读 / context 学习清单·延伸。
 *   - 每个中心自带 8 步研究步骤（paper_steps），状态由 agent 维护，页面可见「做到哪一步」。
 *   - 条目只是对 works 的引用：同一篇出现在两个中心 = 两行 paper_items，works/assets 仍只有一份，PDF 天然共用。
 *
 * 幂等口径（--mode=merge）：
 *   - 分组：不存在则建；已存在只补空的锚点字段，绝不覆盖用户改过的内容。
 *   - 条目：按 (分组, work) 幂等；已存在但角色/写作用文案与计划不一致 → 就地改（不报冲突）；
 *           计划里没有的旧条目 → 标成 dropped（可恢复），让中心视图保持「基座 → 拼接件 → 学习清单」三层干净。
 *   - 步骤：按 (分组, seq) 幂等；标题/说明不一致 → 就地改。
 *   - 主张：按 (分组, 标题) 幂等；链接按 (主张, 条目) 幂等。
 *
 * 退出码：0 = 正常；1 = 参数/运行错误，或文献库里找不到计划中的编号。
 */
import { loadConfig, paths } from '../config.js';
import { openDb, closeDb, get, all } from '../db.js';
import { migrate } from '../migrate.js';
import { initLogger } from '../logger.js';
import {
  createProject,
  addItem,
  patchItem,
  patchProject,
  createClaim,
  linkClaim,
  createStep,
  patchStep,
  listProjects,
} from '../services/papers.js';

const USAGE = [
  '用法：node server/cli/seed-papers.js [--mode=dry-run|merge] [--json]',
  '  默认：--mode=dry-run（只报告，不写库）',
].join('\n');

/** 8 步骨架：所有中心共用同一套研究流程，detail 由各中心自己填 */
function stepsFor(spec) {
  const b = spec.base.no;
  const sp = spec.splice.map((s) => s.no).join(' / ');
  return [
    {
      title: '读透基座',
      detail: `把 ${b}《${spec.base.short}》读成三样东西：①它解决的问题与假设；②它的方法流水线（每一步的输入输出）；③它自报的实验设置与指标口径。产出：一页笔记 + 一张方法流程图 + 一张「它没做什么」清单。`,
      output: '基座笔记（1 页）+ 方法流程图 + 缺口清单',
    },
    {
      title: '复现基座',
      detail: `在 ${spec.reproScope} 上跑通 ${b} 的最小实现，指标对齐原文同一口径（${spec.metric}）。跑不通就退一步：只复现「它的关键一步」。产出：可重复跑的命令 + 复现结果表（我 vs 原文）。`,
      output: '复现脚本 + 结果对照表',
    },
    {
      title: '定位缺口',
      detail: `拿 ${b} 的缺口清单去比对 ${sp}：哪些缺口这几篇正好有现成解法、哪些没人做。写成 2–3 条候选缺口，每条标注「它为什么没做 / 我为什么能做」。产出：缺口表 + 选定 1 条。`,
      output: '缺口表（2–3 条，选定 1 条）',
    },
    {
      title: '设计创新点',
      detail: `把选定的缺口落成「拼接方案」：${b} 的哪一段换成/补上 ${sp} 的哪个模块，接口是什么、新增哪些字段/损失/流程。写成一段能画进论文 Figure 1 的伪代码 + 一句 claim（可被证伪）。产出：方案图 + claim 一句话 + 预注册判据。`,
      output: '方案图 + claim + 预注册判据（写进研究主张）',
    },
    {
      title: '实现',
      detail: `按方案图落地代码：先跑通「基座 + 拼接件」的最小拼接，再补边界情况。每一步都要能在关掉 LLM Key 的情况下确定性重跑（固定 seed、记录 git 版本与 registry 快照）。产出：可运行的流水线 + 一次 smoke 记录。`,
      output: '代码 + smoke 运行记录',
    },
    {
      title: '对比实验',
      detail: `同批任务、同口径跑四组：基座原版 / 只加拼接件不加创新 / 我的方案 / 更强的外部基线。报 ${spec.metric} + 成本 + 时延，给出均值与置信区间（至少 3 个 seed）。产出：主结果表 + 一张对比图。`,
      output: '主结果表 + 对比图',
    },
    {
      title: '消融',
      detail: `逐个拆开拼接件与我的改动，确认提升不是来自「多跑了节点」或「换了更贵的模型」。同时报反指标（${spec.counterMetric}），避免用降级换分数。产出：消融表 + 反指标表。`,
      output: '消融表 + 反指标表',
    },
    {
      title: '写作',
      detail: `按 target venue 的模板写：Intro 用缺口表开头，Method 用方案图，Experiment 用主结果 + 消融，Threats 明写「单机、单数据集、无 LLM 训练」。把本文新增的每条 claim 与研究主张一一对应。产出：初稿 + 图表源文件。`,
      output: '论文初稿 + 图表源文件',
    },
  ];
}

/**
 * 5 个研究中心。
 * base = 基座（1 篇）；splice = 拼接件（3 篇）；must = 学习清单·必读（5 篇）；extend = 学习清单·延伸（15 篇）。
 * 标题只用来做 dry-run 报告，真正的题录永远取自文献库 works 表（不复制）。
 */
const SEED = [
  {
    key: 'd1-wf',
    title: '方向1 · 工作流优化',
    direction: 'LLM Agent 工作流的编排、可复现执行与结构化优化',
    purpose:
      '基座是 CB-Orchestrator（2026，用 contextual bandit 在线调工作流）；拼接 FAOPs 的范式代数、Jev-LiteMAS 的「决策/生成分离」、' +
      'OptOnce-ExecFast 的延迟感知缓存，做成「可复现代数 + 在线选路 + 延迟预算」三件套。核心 claim：工作流优化不该去搜节点集合，' +
      '该在前缀锚点之后只搜后缀的选择策略。',
    note: '基座：CB-Orchestrator（agentwf 7.16）；拼接：7.14 / 8.24 / 7.15。已有 3 条研究主张（E-Q-001 / E-FID-001 / E-SEL-001）。',
    center: { systemPath: 'D:\\智能排故Agent开发', systemLabel: '智能排故 Agent（PHM 工作流内核）' },
    repoPath: 'D:\\智能排故Agent开发\\magent-main',
    docs: [
      {
        label: 'v3 方向（现行）',
        path: 'D:\\智能排故Agent开发\\智能排故Agent-工作流优化方向-v3（修订）.md',
        note: 'M→F→S→A 四步脊柱 + 三个 claim + 16 周表',
      },
      {
        label: 'v2 研发执行方案',
        path: 'D:\\智能排故Agent开发\\智能排故Agent-工作流与研发执行方案-v2.md',
        note: '缺口表 G-* 与优化项 OPT-01…30',
      },
      {
        label: '工作流机制详解',
        path: 'D:\\智能排故Agent开发\\智能排故Agent-工作流机制详解.md',
        note: '编译器 / 执行器 / 五层校验链路',
      },
    ],
    reproScope: '智能排故 Agent 的 74 任务 taskset（CWRU/PU/HUST）',
    metric: '结论覆盖率、诊断准确率、单任务成本、端到端时延',
    counterMetric: '假恢复率、静默降级率',
    base: {
      no: '7.16',
      short: 'CB-Orchestrator: Adaptive Workflow Optimization for LLM Agents via Contextual Bandits',
      roleNote:
        '基座：把「选哪条工作流」当成 contextual bandit 在线学习，而不是离线一次性搜图。本文的一切优化都以它为骨架。',
      reuse: 'bandit 的状态特征（任务类型/上下文长度/可用工具数）、奖励定义、在线更新流程。',
      gap: '只在「给定候选集」里选，没有回答候选从哪来；也不要求执行可复现，失败样本直接丢。',
    },
    splice: [
      {
        no: '7.14',
        short: 'FAOPs: Normal Forms and an Algebra for AI Agent Workflows',
        roleNote: '拼接件：给 agent 工作流一个「代数 + 范式」，让两个工作流能等价判定与合并 —— 正是基座缺的候选空间构造。',
        reuse: '范式定义与等价规则，可直接当「结构等价类」的判据，把同拓扑换模型的候选折叠成一个。',
        gap: '只做静态等价，不含成本/延迟，也不谈在线学习。',
      },
      {
        no: '8.24',
        short: 'Jev-LiteMAS: Separating Decisions from Generation',
        roleNote: '拼接件：把「决策」与「生成」拆开，正好对上本系统「确定性执行器 + LLM 仅在必要处介入」的架构。',
        reuse: '决策/生成的边界与接口划分，用来给节点标注 execution_kind。',
        gap: '不管工作流级的选择与预算分配。',
      },
      {
        no: '7.15',
        short: 'Optimize Once Execute Fast: Latency-Aware Multi-Agent Workflow Learning',
        roleNote: '拼接件：把延迟当一等约束，提供「先优化一次、之后快速执行」的缓存思路。',
        reuse: '延迟预算的表述与缓存失效条件，可直接映射到前缀产物缓存。',
        gap: '缓存粒度是整条工作流，不是前缀/后缀分离，因此无法解释「重叠集中在前缀」。',
      },
    ],
    must: [
      { no: '4.4', short: 'LLM 自主 Agent 综述', note: '术语与架构骨架（规划/记忆/工具），related work 第一来源。' },
      { no: '2.4', short: 'Workflow Patterns', note: '控制流模式的命名体系，把 agent 步骤写成可判定的模式。' },
      { no: '7.13', short: 'Mining the Design Space of Multi-Agent Workflows', note: '设计空间怎么切分，决定「候选」的定义。' },
      { no: '15.25', short: 'Δτ-Bench', note: '工作流改造前后怎么度量差异，评测口径参考。' },
      { no: '19.8', short: 'FunSearch', note: '「程序搜索 + 评估器」的范式，对应本章的候选生成与打分。' },
    ],
    extend: [
      { no: '4.7', short: '另一篇 LLM Agent 综述' },
      { no: '2.10', short: 'Nextflow：可复现计算工作流' },
      { no: '2.11', short: 'Parsl：任务图并行调度' },
      { no: '4.11', short: '工业 agent 实践手册' },
      { no: '1.19', short: 'Intelligent Agents（1995）' },
      { no: '1.8', short: 'Contract Net（1980）' },
      { no: 'ML-6.21', short: 'Hyperband' },
      { no: 'ML-7.2', short: 'ENAS：参数共享' },
      { no: '7.1', short: 'AFlow：自动生成 agentic 工作流' },
      { no: '7.17', short: 'DynaFlow' },
      { no: '8.25', short: 'Why Agentic Workflows Fail' },
      { no: '12.28', short: 'VeriCUA' },
      { no: '14.30', short: 'Elicitation or Expansion' },
      { no: '14.31', short: 'Object-Oriented Harness' },
      { no: '14.32', short: 'MemoryTax' },
    ],
    claims: [
      {
        title: '节点成功率不是工作流质量的代理',
        detail:
          '现有评测拿「成功节点比例」当质量分。但同一个成功节点里，规则猜测与已训练模型给出的是不同强度的结论；' +
          '把两者混在一起平均，会让「少跑节点、少给结论」的系统看起来更好。',
        method:
          '怎么验：对 diagnosis 的 11 个提供者跑同一批任务，分别统计节点成功率与 label 准确率，比较两种排序的 Kendall τ；' +
          '预注册判据 |τ| < 0.3 即认为成功率不能代理质量。',
        evidence:
          '已有证据 基线 v2：spectrum 切片 37 个任务 100% 通过，diagnosis 切片 37 个任务 0% —— 差异全部来自 step_3 的 MODEL_REQUIRED，' +
          '与「诊断得对不对」无关。也就是说 success 只反映「有没有模型」，不反映「结论对不对」。',
        status: 'exploring',
        expRefs: ['E-Q-001'],
        docRef: '智能排故Agent-工作流优化方向-v3（修订）.md',
        links: [
          { no: 'ML-6.21', relation: 'method' },
          { no: '7.1', relation: 'contrast' },
        ],
      },
      {
        title: '保真算子必须保序、并且就近施加在产出节点上',
        detail:
          '工作流选择实验要靠低保真代理来省算力。若代理只保留形状而打乱方法之间的相对优劣，选择算法学到的就是噪声；' +
          '若把采样施加在入口（信号产生之后、特征提取之前），频谱结构已经被破坏，任何下游方法都无法复原。',
        method:
          '怎么验：7 个保真算子（F0 恒等 … F6 样本子集）× 42 个任务 × 5 个种子；报告 Spearman ρ_S、Top1 一致率与类别翻转率 flip，' +
          '判据 ρ_S ≥ 0.8 且 Top1 ≥ 0.8 且成本比 ≤ 0.25。',
        evidence:
          '已有证据 F1（无抗混叠抽稀）会把 BPFO 谐波折叠到低频带，类别判断直接翻转；F5（包络域，带通 1–5 kHz → Hilbert → 抽 20×）' +
          '保留包络谱的边频结构，成本约 1/20。',
        status: 'planned',
        expRefs: ['E-FID-001'],
        docRef: '智能排故Agent-工作流优化方向-v3（修订）.md',
        links: [
          { no: '2.10', relation: 'method' },
          { no: 'ML-6.21', relation: 'contrast' },
        ],
      },
      {
        title: '候选重叠集中在前缀，学分应锚定锚点而不是均匀分配',
        detail:
          '211 条能力里只有 92 条可达，205 个产物里只有 4 个被消费，真实拓扑是「1 根 + 10 分支点 + 3–4 跳主链」。' +
          '这意味着任意两个候选在前缀上高度重合，差异只出现在后缀；均匀给每个节点分预算等于把大部分算力重复花在同一段前缀上。',
        method:
          '怎么验：受控任务族 bench，横轴 s = 前缀占全链成本比例，比较 Anchored-SCT（前缀产物缓存复用、预算只投后缀）' +
          '与 SCT-MFWS / Random / Successive-Halving / Independent-UCB 的 budget-regret 与选择准确率；成本比预测 ≈ (1−s)+s/k，相图非单调，最优 s ≈ 0.5–0.7。',
        evidence:
          '已有证据 k=8 的候选里 5–7 个是「同拓扑换模型」；契约静态可达性分析：112 条能力卡在无提供者的 selected_data_ref，6 条卡 selected_signal_ref。',
        status: 'planned',
        expRefs: ['E-SEL-001'],
        docRef: '智能排故Agent-工作流优化方向-v3（修订）.md',
        links: [
          { no: '7.1', relation: 'contrast' },
          { no: 'ML-6.21', relation: 'method' },
          { no: '4.4', relation: 'background' },
        ],
      },
    ],
  },
  {
    key: 'd2-edge',
    title: '方向2 · 轻量化与边缘部署',
    direction: '压缩 / 量化 / 高效结构 + 边缘推理的评测口径',
    purpose:
      '基座是 Phoneme-inspired lightweight transformer（2026，把语音帧的思想搬到轴承振动帧）；拼接 HAQ-ViT 的可微量化、' +
      'Deployment-Aware Compression 的部署约束、Latency-Aware Pruning 的延迟感知剪枝，做成「给定边缘预算的一站式压缩配方」。',
    note: '基座：LW-16.10；拼接：LW-3.5 / LW-1.2 / LW-2.4。',
    center: { systemPath: 'D:\\智能排故Agent开发', systemLabel: '智能排故 Agent（边缘侧 PHM 模型）' },
    reproScope: 'CWRU/PU/HUST 三数据集 + 单张 3060 的端侧模拟（batch=1、fp16/INT8）',
    metric: '参数量、FLOPs、INT8 精度掉点、端到端时延 p95、内存峰值',
    counterMetric: '掉点集中在少数类别（长尾召回）、伪量化退化',
    base: {
      no: 'LW-16.10',
      short: 'Phoneme-inspired acoustic frame lightweight transformer for bearing fault',
      roleNote:
        '基座：把一维振动做成「声学帧」再进轻量 transformer，端侧可跑且精度不塌 —— 本文所有压缩改动都挂在它上面。',
      reuse: '帧化（frame）前端、轻量注意力块、端侧部署脚本与指标口径。',
      gap: '只优化结构，不含量化/剪枝的协同；也没有把「压缩后诊断结论是否还站得住」作为约束。',
    },
    splice: [
      {
        no: 'LW-3.5',
        short: 'HAQ-ViT',
        roleNote: '拼接件：可微的混合精度量化搜索，给基座的注意力块分配不同位宽。',
        reuse: '位宽搜索的目标函数与温度退火策略。',
        gap: '面向 ViT 分类，不处理振动信号的时序卷积段。',
      },
      {
        no: 'LW-1.2',
        short: 'Deployment-Aware Compression of LLMs',
        roleNote: '拼接件：把「部署约束」写进压缩目标，而不是压完再看能不能部署。',
        reuse: '约束建模方式（时延/内存预算作为硬约束）。',
        gap: 'LLM 语境，用到的是 KV 缓存与权重，不涉及振动帧。',
      },
      {
        no: 'LW-2.4',
        short: 'Latency-Aware Pruning and Quantization',
        roleNote: '拼接件：剪枝与量化联合、以实测延迟为目标函数。',
        reuse: '延迟查表（latency lookup table）与联合搜索的调度。',
        gap: '未与故障诊断的「可分性」挂钩：剪完之后类间边界是否还在不管。',
      },
    ],
    must: [
      { no: 'LW-1.19', short: '模型压缩与加速综述', note: '压缩方法分类轴，写 related work 的骨架。' },
      { no: 'LW-6.32', short: 'MobileNetV2', note: '倒残差 + 线性瓶颈，端侧高效块的标准参照。' },
      { no: 'LW-16.19', short: 'LiConvFormer', note: '轻量 transformer 用于故障诊断的强基线。' },
      { no: 'LW-9.8', short: 'Edge Intelligence 综述（2025）', note: '边缘智能的部署与评测口径。' },
      { no: 'LW-6.34', short: 'ShuffleNetV2', note: '「高效网络该看什么指标」的四条准则。' },
    ],
    extend: [
      { no: 'LW-1.9', short: '轻量目标检测综述' },
      { no: 'LW-17.15', short: 'Adaptive KD' },
      { no: 'LW-14.12', short: 'DVFO' },
      { no: 'LW-17.14', short: '联邦云边' },
      { no: 'LW-6.27', short: 'MobileNetV3' },
      { no: 'LW-6.36', short: 'ShuffleNet' },
      { no: 'LW-10.3', short: 'CAGR' },
      { no: 'LW-17.8', short: 'MobiKanViT' },
      { no: 'LW-21.1', short: '轻量残差边缘部署' },
      { no: 'LW-5.4', short: 'La-LoRA' },
      { no: 'LW-8.8', short: '（待补题录）' },
      { no: 'LW-16.5', short: '（待补题录）' },
      { no: 'LW-7.24', short: 'Swin Transformer' },
      { no: 'LW-1.22', short: 'Edge Computing 综述' },
      { no: 'LW-3.35', short: '量化整数推理（2017）' },
    ],
  },
  {
    key: 'd3-sp',
    title: '方向3 · 信号处理',
    direction: '冲击/循环平稳特征提取 + 噪声与鲁棒滤波',
    purpose:
      '基座是 Vector Envelope Spectrum Estimator（2026，双通道包络谱估计）；拼接 product envelope spectrum 的多频带乘积、' +
      '轻量多专家小波 transformer 的特征路由、vibration-weighted MCKD 的加权解卷积，做成「弱故障在强噪声下还能出峰」的特征链。',
    note: '基座：SP-41；拼接：SP-68 / SP-313 / SP-151。',
    center: { systemPath: 'D:\\智能排故Agent开发', systemLabel: '智能排故 Agent（信号处理能力链）' },
    reproScope: 'CWRU/PU/HUST 原始振动记录 + 自建低信噪比切片（SNR −10…0 dB）',
    metric: '包络谱峰值信噪比、特征频率定位误差、下游诊断准确率、单样本耗时',
    counterMetric: '过分解引入的虚假峰、参数敏感性（换工况就失效）',
    base: {
      no: 'SP-41',
      short: 'Vector Envelope Spectrum Estimator: A Source Double-Channel Feature Extraction Method',
      roleNote: '基座：双通道包络谱估计，把「谁贡献了这个峰」从单通道里拆出来 —— 本文的特征链从它开始。',
      reuse: '双通道包络估计流程、频谱峰值显着性度量。',
      gap: '只处理单源双通道，未考虑强噪声下的带选择；也不与解卷积前端组合。',
    },
    splice: [
      {
        no: 'SP-68',
        short: 'product envelope spectrum',
        roleNote: '拼接件：多频带包络谱相乘，抑制随机峰、突出被多个频带共同支持的故障特征。',
        reuse: '频带划分与乘积规则。',
        gap: '频带选择靠经验，噪声强时乘积会把弱峰一起抹掉。',
      },
      {
        no: 'SP-313',
        short: 'lightweight multi-expert wavelet transformer',
        roleNote: '拼接件：多专家小波 + 轻量 transformer，学「哪种小波基适合当前信号」。',
        reuse: '专家路由与特征拼接方式。',
        gap: '推理成本高于传统方法，未与包络谱后端对齐。',
      },
      {
        no: 'SP-151',
        short: 'vibration-weighted MCKD',
        roleNote: '拼接件：加权最大相关峭度解卷积，在解卷积阶段就把「与故障周期一致」的权重抬高。',
        reuse: '加权策略与周期先验的注入点。',
        gap: '需要周期先验，先验错就放大概率；无自适应。',
      },
    ],
    must: [
      { no: 'SP-40', short: 'Box-Cox 稀疏度指标', note: '稀疏度度量的判据设计与阈值。' },
      { no: 'SP-66', short: '同步压缩变换', note: '时频聚集性，用于弱冲击定位。' },
      { no: 'SP-205', short: 'Kalman 滤波', note: '状态估计与降噪的基础参照。' },
      { no: 'SP-94', short: '小波多分辨分析', note: '多尺度分解的经典口径。' },
      { no: 'SP-32', short: 'frequency slice graph spectrum', note: '把频谱当图处理，另一条特征路径。' },
    ],
    extend: [
      { no: 'SP-132', short: 'double-refined SGMD' },
      { no: 'SP-133', short: 'feature mode decomposition' },
      { no: 'SP-128', short: '角度域 FMD' },
      { no: 'SP-149', short: 'max L-kurtosis 解卷积' },
      { no: 'SP-317', short: 'Mamba 声学弱故障' },
      { no: 'SP-111', short: 'reweighted SVD' },
      { no: 'SP-125', short: '自适应 FMD' },
      { no: 'SP-110', short: '可学习小波包' },
      { no: 'SP-315', short: '物理信息网络' },
      { no: 'SP-126', short: 'transformer 关键模态' },
      { no: 'SP-176', short: '核稀疏表示' },
      { no: 'SP-256', short: '移动时域鲁棒滤波' },
      { no: 'SP-306', short: '众包噪声标签' },
      { no: 'SP-119', short: 'EMD / Hilbert 谱' },
      { no: 'SP-296', short: 'ResNet 用于故障诊断' },
    ],
  },
  {
    key: 'd4-ring',
    title: '方向4 · 导电滚动式接触环',
    direction: '载流摩擦磨损、接触电阻与轴电流的建模与诊断',
    purpose:
      '基座是 Surface-Resolved Multiphysics Modeling of Current-Carrying Wear in Slip Rings（2026）；拼接接触电阻模型、' +
      '电流下接触电阻演化、电流-法向力耦合的滚滑试验，做成「电-热-力耦合 → 可测电特征 → 故障判据」的闭环。',
    note: '基座：RING-2.3；拼接：RING-3.1 / ROLL-2.2 / ROLL-2.1。',
    center: { systemPath: 'D:\\智能排故Agent开发', systemLabel: '智能排故 Agent（滚环故障诊断）' },
    reproScope: '公开电接触/轴电流试验数据 + 滚环台架实测（若台架不可用，先用文献给出的参数做有限元复算）',
    metric: '接触电阻预测误差、磨屑/磨损率趋势一致性、故障特征可分辨率',
    counterMetric: '模型外推失效（工况一换就崩）、参数不可辨识',
    base: {
      no: 'RING-2.3',
      short: 'Surface-Resolved Multiphysics Modeling and Analysis of Current-Carrying Wear in Slip Rings',
      roleNote: '基座：把滚环的载流磨损做到「表面分辨」的多物理场建模，是本文物理侧的主干。',
      reuse: '电-热-力耦合的控制方程、边界条件与仿真设置。',
      gap: '仿真为主，没有把结果翻译成可测的电/振动特征，也没有诊断闭环。',
    },
    splice: [
      {
        no: 'RING-3.1',
        short: 'contact resistance brush / slip ring model',
        roleNote: '拼接件：接触电阻的显式模型，把基座的「膜/斑点」状态换成可测电阻。',
        reuse: '收缩电阻 + 膜电阻的分解表达式。',
        gap: '稳态模型，不含磨损随时间的演化。',
      },
      {
        no: 'ROLL-2.2',
        short: 'electric current induced contact resistance evolution',
        roleNote: '拼接件：电流作用下接触电阻的演化规律，补上基座缺的时间维度。',
        reuse: '电阻随时间/循环数的演化曲线与拟合形式。',
        gap: '针对滚动接触，未含滚环的滑动分量。',
      },
      {
        no: 'ROLL-2.1',
        short: 'current and normal force in rolling-sliding contact',
        roleNote: '拼接件：电流与法向力的耦合作用，给「载流如何改变磨损率」提供实验依据。',
        reuse: '工况矩阵（电流×载荷）与测量方法。',
        gap: '只到摩擦学量，没有电特征与诊断。',
      },
    ],
    must: [
      { no: 'RING-6.1', short: 'electrical contact friction and wear', note: '电接触摩擦磨损的基本机制。' },
      { no: 'RING-2.4', short: '载流摩擦磨损综述（2025）', note: '研究现状与术语，先建立坐标。' },
      { no: 'RING-2.2', short: 'precious metal sliding contact', note: '贵金属滑动接触的材料与失效形态。' },
      { no: 'ROLL-3.2', short: '轴承电流综述（2025）', note: '轴电流这条干扰路径的整体图景。' },
      { no: 'RING-1.30', short: 'Holm《Electric Contacts》', note: '接触电阻的经典理论（收缩电阻）。' },
    ],
    extend: [
      { no: 'RING-2.5', short: '微动磨损有限元' },
      { no: 'RING-1.3', short: '滚环摩擦变异性' },
      { no: 'RING-4.4', short: '电刷-滚环电弧故障' },
      { no: 'RING-3.2', short: '接触电阻预测' },
      { no: 'ROLL-2.4', short: 'Cu/Cu 氧化' },
      { no: 'ROLL-2.5', short: '铜-石墨接触载荷' },
      { no: 'ROLL-4.36', short: '车用电机轴承放电' },
      { no: 'ROLL-4.29', short: '搓板状损伤' },
      { no: 'ROLL-3.1', short: '摩擦学振动综述' },
      { no: 'ROLL-4.14', short: '耦合预测模型' },
      { no: 'ROLL-4.13', short: '轴电压相关性' },
      { no: 'ROLL-4.92', short: 'Bearing Currents' },
      { no: 'ROLL-4.45', short: '陶瓷轴承轴电压实测' },
      { no: 'RING-2.44', short: '微动滑移判据' },
      { no: 'RING-2.38', short: '（待补题录）' },
    ],
  },
  {
    key: 'fusion',
    title: '融合 · 四方向 = 一篇论文的 4 个创新点',
    direction: '工作流优化（编排）× 轻量化边缘部署（算力）× 信号处理（特征）× 导电滚动接触环（载体）',
    purpose:
      '一篇论文承载四个创新点：载体是导电滚动式接触环，信号处理做特征，边缘轻量化保证可部署，工作流优化把整条链路编排成可复现流水线。' +
      '基座取工作流那条（CB-Orchestrator），拼接件直接用另外三个方向的基座 —— 这样四个创新点在方法上互相咬合，而不是四张皮。',
    note: '基座：7.16；拼接：LW-16.10 / SP-41 / RING-2.3（即其余三方向的基座）。',
    center: { systemPath: 'D:\\智能排故Agent开发', systemLabel: '智能排故 Agent（端到端滚环诊断流水线）' },
    repoPath: 'D:\\智能排故Agent开发\\magent-main',
    reproScope: '滚环台架（或替代数据集）→ 端到端流水线，单卡 3060 + 模拟边缘端（batch=1）',
    metric: '端到端诊断结论覆盖率与正确率、单次判故成本/时延、边缘端可部署性（参数量/内存）',
    counterMetric: '为跑通而删节点、为省算力而静默降级',
    base: {
      no: '7.16',
      short: 'CB-Orchestrator: Adaptive Workflow Optimization for LLM Agents via Contextual Bandits',
      roleNote: '基座：整篇论文的编排骨架 —— 在候选工作流上用 bandit 在线选路。',
      reuse: 'bandit 状态/奖励设计、在线更新。',
      gap: '不含物理侧的信号处理与边缘预算约束。',
    },
    splice: [
      {
        no: 'LW-16.10',
        short: 'Phoneme-inspired lightweight transformer',
        roleNote: '拼接件（创新点2 算力）：_edge 侧的特征提取网络，保证整条流水线能在边缘端跑。',
        reuse: '帧化前端 + 轻量注意力块。',
        gap: '不含工作流级调度，也不管物理机理。',
      },
      {
        no: 'SP-41',
        short: 'Vector Envelope Spectrum Estimator',
        roleNote: '拼接件（创新点3 特征）：把滚环的电流/振动信号变成可解释的包络谱特征。',
        reuse: '双通道包络估计。',
        gap: '无载流接触场景先验。',
      },
      {
        no: 'RING-2.3',
        short: 'Current-Carrying Wear in Slip Rings',
        roleNote: '拼接件（创新点4 载体）：给故障机理与特征选择提供物理依据。',
        reuse: '电-热-力耦合模型与特征频段。',
        gap: '无在线诊断闭环。',
      },
    ],
    must: [
      { no: '4.4', short: 'LLM Agent 综述', note: '编排层的术语与骨架。' },
      { no: '2.4', short: 'Workflow Patterns', note: '把「采集→特征→推理→部署」写成可判定的控制流。' },
      { no: 'LW-1.19', short: '模型压缩综述', note: '边缘部署的方法地图。' },
      { no: 'RING-6.1', short: '电接触摩擦磨损', note: '载体失效机理。' },
      { no: 'ROLL-3.2', short: '轴承电流综述', note: '轴电流干扰的上位图景。' },
    ],
    extend: [
      { no: '7.14', short: 'FAOPs：工作流代数' },
      { no: '8.24', short: 'Jev-LiteMAS' },
      { no: '7.15', short: 'OptOnce-ExecFast' },
      { no: 'LW-3.5', short: 'HAQ-ViT' },
      { no: 'LW-1.2', short: '部署感知压缩' },
      { no: 'SP-68', short: 'product envelope spectrum' },
      { no: 'SP-313', short: '多专家小波 transformer' },
      { no: 'SP-66', short: '同步压缩变换' },
      { no: 'RING-3.1', short: '接触电阻模型' },
      { no: 'ROLL-2.2', short: '接触电阻演化' },
      { no: 'ROLL-2.1', short: '电流-法向力耦合' },
      { no: 'RING-2.4', short: '载流摩擦磨损综述' },
      { no: 'LW-16.19', short: 'LiConvFormer' },
      { no: '15.25', short: 'Δτ-Bench' },
      { no: '7.13', short: 'Mining the Design Space' },
    ],
  },
];

function parseArgs(argv) {
  const out = { mode: 'dry-run', json: false };
  for (const a of argv) {
    if (a === '--json') out.json = true;
    else if (a.startsWith('--mode=')) out.mode = a.slice('--mode='.length);
    else if (a === '--merge') out.mode = 'merge';
    else if (a === '--dry-run') out.mode = 'dry-run';
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`未知参数：${a}\n${USAGE}`);
      process.exit(1);
    }
  }
  if (!['dry-run', 'merge'].includes(out.mode)) {
    console.error(`--mode 只能是 dry-run / merge，收到：${out.mode}`);
    process.exit(1);
  }
  return out;
}

/** 计划里的条目：基座 1 + 拼接件 3 + 必读 5 + 延伸 15 */
function plannedItems(spec) {
  const out = [];
  out.push({ ...spec.base, role: 'core' });
  for (const s of spec.splice) out.push({ ...s, role: 'method' });
  for (const m of spec.must) out.push({ ...m, role: 'baseline' });
  for (const e of spec.extend) out.push({ ...e, role: 'context' });
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  initLogger({ logDir: paths.logDir, logLevel: cfg.server.logLevel });
  openDb(cfg.server.dbPath);
  migrate();

  const known = new Map(listProjects().map((p) => [p.key, p]));
  const report = {
    mode: args.mode,
    projects: [],
    created: 0,
    reRoleed: 0,
    skipped: 0,
    dropped: 0,
    stepsCreated: 0,
    stepsUpdated: 0,
    claimsCreated: 0,
    claimsSkipped: 0,
    linksCreated: 0,
    linkErrors: [],
    missingWorks: [],
  };

  for (const spec of SEED) {
    const entry = {
      key: spec.key,
      title: spec.title,
      existed: known.has(spec.key),
      center: 'unchanged',
      items: [],
      steps: [],
      claims: [],
    };
    if (args.mode === 'merge') {
      if (!known.has(spec.key)) createProject(projectInput(spec));
      else entry.center = applyCenter(spec, known.get(spec.key));
    }
    const projRow =
      args.mode === 'merge' ? get('SELECT id FROM paper_projects WHERE key = ?', [spec.key]) : null;

    // ── 条目：按 (分组, work) upsert ──
    const plannedWorkIds = new Set();
    for (const it of plannedItems(spec)) {
      const work = get('SELECT id, title FROM works WHERE no = ?', [it.no]);
      if (!work) {
        report.missingWorks.push(it.no);
        entry.items.push({ no: it.no, role: it.role, action: 'missing-work' });
        continue;
      }
      plannedWorkIds.add(work.id);
      const existing = projRow
        ? get('SELECT id, role, role_note FROM paper_items WHERE project_id = ? AND work_id = ?', [
            projRow.id,
            work.id,
          ])
        : null;
      if (existing) {
        const planNote = String(it.roleNote || '');
        const curNote = String(existing.role_note || '');
        const sameRole = existing.role === it.role;
        // 计划里有文案就按文案比对；没有文案时只比角色，
        // 但「旧口径」的残留文案（方法来源/对比基线/背景…）要清掉，避免学习清单里挂着写作用的措辞。
        const sameNote = planNote ? curNote === planNote : !staleRoleNote(curNote);
        if (sameRole && sameNote) {
          report.skipped += 1;
          entry.items.push({ no: it.no, role: it.role, action: 'exists' });
          continue;
        }
        if (args.mode === 'merge') {
          const patch = { role: it.role, state: 'candidate', ...pickWriting(it) };
          if (!planNote && staleRoleNote(curNote)) patch.roleNote = '';
          patchItem(existing.id, patch);
          report.reRoleed += 1;
        }
        entry.items.push({ no: it.no, role: it.role, action: args.mode === 'merge' ? 're-role' : 'would-re-role' });
        continue;
      }
      if (args.mode === 'merge') {
        addItem(spec.key, { workId: work.id, role: it.role, state: 'candidate', ...pickWriting(it) });
        report.created += 1;
      }
      entry.items.push({ no: it.no, role: it.role, action: args.mode === 'merge' ? 'added' : 'would-add' });
    }

    // ── 计划外的旧条目：标 dropped（不删，可恢复） ──
    if (projRow) {
      const rows = all(
        `SELECT pi.id, pi.work_id, pi.role, pi.state, w.no
           FROM paper_items pi LEFT JOIN works w ON w.id = pi.work_id
          WHERE pi.project_id = ? AND pi.state != 'dropped'`,
        [projRow.id],
      );
      for (const r of rows) {
        if (plannedWorkIds.has(r.work_id)) continue;
        if (args.mode === 'merge') patchItem(r.id, { state: 'dropped' });
        report.dropped += 1;
        entry.items.push({ no: r.no || `#${r.work_id}`, role: r.role, action: 'dropped' });
      }
    }

    // ── 步骤：按 (分组, seq) upsert ──
    const steps = stepsFor(spec);
    if (projRow) {
      const bySeq = new Map(
        all('SELECT id, seq, title, detail FROM paper_steps WHERE project_id = ?', [projRow.id]).map((s) => [
          Number(s.seq),
          s,
        ]),
      );
      steps.forEach((st, idx) => {
        const seq = idx + 1;
        const cur = bySeq.get(seq);
        if (!cur) {
          if (args.mode === 'merge') createStep(spec.key, { ...st, seq });
          report.stepsCreated += 1;
          entry.steps.push({ seq, title: st.title, action: args.mode === 'merge' ? 'added' : 'would-add' });
          return;
        }
        if (cur.title !== st.title || String(cur.detail || '') !== st.detail) {
          if (args.mode === 'merge') {
            patchStep(cur.id, { title: st.title, detail: st.detail, output: st.output });
          }
          report.stepsUpdated += 1;
          entry.steps.push({ seq, title: st.title, action: args.mode === 'merge' ? 'updated' : 'would-update' });
        } else {
          entry.steps.push({ seq, title: st.title, action: 'exists' });
        }
      });
    }

    // ── 主张：按标题幂等；存在则只补链接 ──
    for (const cl of spec.claims || []) {
      if (args.mode !== 'merge') {
        entry.claims.push({ title: cl.title, action: projRow ? 'would-add' : 'would-add' });
        continue;
      }
      const existing = get('SELECT id FROM paper_claims WHERE project_id = ? AND title = ?', [
        projRow.id,
        cl.title,
      ]);
      let claimId = existing?.id;
      if (claimId) {
        report.claimsSkipped += 1;
        entry.claims.push({ title: cl.title, action: 'exists' });
      } else {
        const created = createClaim(spec.key, {
          title: cl.title,
          detail: cl.detail,
          method: cl.method,
          evidence: cl.evidence,
          status: cl.status,
          expRefs: cl.expRefs,
          docRef: cl.docRef,
        });
        claimId = created.id;
        report.claimsCreated += 1;
        entry.claims.push({ title: cl.title, action: 'added' });
      }
      for (const l of cl.links || []) {
        const item = get(
          `SELECT pi.id FROM paper_items pi JOIN works w ON w.id = pi.work_id
            WHERE pi.project_id = ? AND w.no = ?`,
          [projRow.id, l.no],
        );
        if (!item) {
          report.linkErrors.push(`${cl.title} ← ${l.no}：本组没有这条文献`);
          continue;
        }
        const has = get('SELECT id FROM paper_claim_links WHERE claim_id = ? AND item_id = ?', [claimId, item.id]);
        if (has) continue;
        try {
          linkClaim(claimId, { itemId: item.id, relation: l.relation });
          report.linksCreated += 1;
        } catch (e) {
          report.linkErrors.push(`${cl.title} ← ${l.no}：${e.message}`);
        }
      }
    }

    report.projects.push(entry);
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`论文库种子（v14 研究中心） · ${args.mode === 'merge' ? '写库' : 'dry-run（不写库，加 --mode=merge 生效）'}`);
    for (const p of report.projects) {
      const tag = p.existed ? '已存在' : args.mode === 'merge' ? '新建' : '将新建';
      console.log(`\n[${p.key}] ${p.title}  —— ${tag}`);
      const marks = { added: '＋', 'would-add': '＋', exists: '=', 're-role': '↻', 'would-re-role': '↻', dropped: '－', 'missing-work': '？', updated: '↻', 'would-update': '↻' };
      for (const it of p.items) {
        console.log(`  ${marks[it.action] || '?'} ${String(it.no).padEnd(10)} ${String(it.role || '').padEnd(9)} ${it.action}`);
      }
      if (p.center !== 'unchanged') console.log(`  锚点：${p.center}`);
      for (const s of p.steps) {
        console.log(`  ${marks[s.action] || '?'} 步骤 ${String(s.seq).padEnd(2)} ${s.title}  (${s.action})`);
      }
      for (const c of p.claims) {
        console.log(`  ${marks[c.action] || '?'} 主张 ${c.title}`);
      }
    }
    console.log(
      `\n合计：新建条目 ${report.created}，改角色/文案 ${report.reRoleed}，已一致 ${report.skipped}，标为排除 ${report.dropped}；` +
        `步骤 新建 ${report.stepsCreated} / 更新 ${report.stepsUpdated}；` +
        `主张 新建 ${report.claimsCreated} / 已存在 ${report.claimsSkipped}，新挂链接 ${report.linksCreated}` +
        (report.linkErrors.length ? `\n链接问题：\n  ${report.linkErrors.join('\n  ')}` : '') +
        (report.missingWorks.length ? `\n文献库里找不到的编号 ${report.missingWorks.join(', ')}` : ''),
    );
  }

  closeDb();
  if (report.missingWorks.length) process.exitCode = 1;
}

/** 只把非空的写作用字段带过去，避免把空串写成「已编辑」 */
function pickWriting(it) {
  const out = {};
  for (const k of ['roleNote', 'reuse', 'gap']) if (it[k]) out[k] = it[k];
  return out;
}

/** 旧口径的角色说明（v12/v13 的「方法来源 / 对比基线 / 背景与反证 / 主线核心」）——学习清单里不该再出现 */
function staleRoleNote(text) {
  return /^(主线核心|方法来源|方法出处|对比基线|背景与反证|背景：|创新点[0-9１-９])/.test(String(text || '').trim());
}

/** 种子 spec → createProject 的入参（扁平字段名） */
function projectInput(spec) {
  const c = spec.center || {};
  return {
    key: spec.key,
    title: spec.title,
    direction: spec.direction,
    purpose: spec.purpose,
    note: spec.note,
    centerSystemPath: c.systemPath || '',
    centerSystemLabel: c.systemLabel || '',
    centerPaperNo: c.paperNo || '',
    repoPath: spec.repoPath || '',
    docs: spec.docs || [],
  };
}

/**
 * 已有分组：锚点只补空着的，绝不覆盖用户改过的内容；
 * 但 `purpose` / `note` 是「这个中心的研究内容」——由 agent 维护，按计划同步。
 * 返回 'updated' / 'unchanged'。
 */
function applyCenter(spec, project) {
  const c = spec.center || {};
  const patch = {};
  if (!project.center?.systemPath && c.systemPath) patch.centerSystemPath = c.systemPath;
  if (!project.center?.systemLabel && c.systemLabel) patch.centerSystemLabel = c.systemLabel;
  if (!project.center?.paper && spec.base?.no) patch.centerPaperNo = spec.base.no;
  if (!project.repoPath && spec.repoPath) patch.repoPath = spec.repoPath;
  if (!(project.docs || []).length && (spec.docs || []).length) patch.docs = spec.docs;
  if (spec.purpose && String(project.purpose || '') !== spec.purpose) patch.purpose = spec.purpose;
  if (spec.note && String(project.note || '') !== spec.note) patch.note = spec.note;
  if (!Object.keys(patch).length) return 'unchanged';
  patchProject(spec.key, patch);
  return 'updated';
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
