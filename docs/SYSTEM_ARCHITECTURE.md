# End-to-End Agents — 系统架构、核心策略与工程方案

本文档完整说明 **End-to-End Agents**（端到端自主软件交付 Agent 工作台）的系统架构、核心执行逻辑、关键工程策略、安全隔离方案以及代码目录映射。

---

## 1. 系统定位与总体架构

**End-to-End Agents** 是一个面向真实代码仓的端到端软件交付 Agent 系统，覆盖 **需求理解 → 仓库探索 → 计划确认 → 原子编辑 → 隔离验证 → 失败自修复 → 审阅交付 → 多轮追问迭代** 全链路。

系统采用 **前后端分离 + 事件溯源状态机 + 隔离工作区执行** 架构：

```mermaid
flowchart TB
  subgraph FE["Frontend Workbench (React 19 + Vite)"]
    UI["CodingRunWorkbench\nCodex 风格对话工作区 / 语音输入 / 实时流"]
    DIFF["UnifiedDiffView\n右侧持久化 Diff 审阅抽屉"]
    TRACE["TraceWaterfallPanel\n耗时瀑布图 / Token 与 KV-Cache 面板"]
    EVALUI["EvalDashboardPanel\n评测基准与三臂消融可视化"]
    REPLAY["DemoThreadView + BeforeAfterModal\n零 API 依赖的典型案例沙盒回放"]
  end

  subgraph API["Backend API & Durable Runtime (Express 5)"]
    ROUTES["aiRoutes.js\nREST + SSE 实时事件流"]
    CTRL["runController.js\n任务调度 / 门禁审批 / 同工作区 Follow-up"]
    STORE["eventStore.js + runReducer.js + runStore.js\n追加式事件日志与确定性状态归约"]
  end

  subgraph CORE["Autonomous Agent Harness"]
    ORCH["codingRun.js + agentLoop.js\nExplore → Plan → Coding → Verify → Repair"]
    CTX["repoMap.js + exploreHandoff.js\nobservationBudget.js + failureSummary.js"]
    TOOLS["editEngine.js + fileTools.js + diffTool.js\ncontentHash 校验 + 写前语法门禁"]
    VERIFY["verifier.js + verificationProfiles.js\nNode 25 --permission 沙盒验证"]
    DELIV["runDeliveryGate.js + prDeliveryAgent.js\npatchHash × reviewGeneration 双绑定交付门禁"]
    WS["workspaceManager.js + workspacePolicy.js\n隔离 Git 工作区与路径边界"]
    MEM["lessonMemoryStore.js\n作用域隔离经验记忆（默认关闭）"]
  end

  subgraph EVAL["Evaluation & Benchmark Harness"]
    PB["fixtures/patchboard\n25 文件内置全栈沙盒（35 项基线测试）"]
    ACC["fixtures/coding-eval/acceptance\nT01–T08 隐藏验收套件"]
    RUNNER["codingEvalRunner.js + ablationRunner.js\n单轮 / 全链路 / 自修复三臂消融评测"]
  end

  UI <-->|REST + SSE| ROUTES
  DIFF --- UI
  TRACE --- UI
  EVALUI <-->|REST| ROUTES
  REPLAY -.离线投影/零网络.- UI
  ROUTES --> CTRL --> STORE
  CTRL --> ORCH
  ORCH --> CTX
  ORCH --> TOOLS --> WS
  ORCH --> VERIFY --> WS
  CTRL --> DELIV --> WS
  ORCH -.opt-in.- MEM
  RUNNER --> ORCH
  RUNNER --> PB
  RUNNER --> ACC
```

---

## 2. 端到端核心执行逻辑

### 2.1 主生命周期状态机

每一次自主编程运行（`coding_run`）都由 `codingRun.js` 与 `runController.js` 协同驱动，按严格阶段推进：

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: 准备隔离工作区 + 注入项目规范
  running --> awaiting_plan_approval: Explore 完成并生成结构化计划
  awaiting_plan_approval --> running: 人工批准计划 (Plan Gate)
  awaiting_plan_approval --> cancelled: 人工拒绝或取消
  running --> verifying: Coding 完成原子编辑
  verifying --> repairing: 测试失败 → failureSummary 结构化诊断
  repairing --> verifying: 定向修复补丁并复测
  verifying --> verified: 宿主机沙盒全量通过（签发回执）
  verified --> awaiting_delivery_approval: 生成预览 Diff + PreCompletionChecklist 全绿
  awaiting_delivery_approval --> committed: 人工批准提交 (Delivery Gate)
  verified --> running: 用户发起 Follow-up（reviewGeneration + 1，旧审批作废）
  awaiting_delivery_approval --> running: 用户发起 Follow-up（reviewGeneration + 1，旧审批作废）
  committed --> running: 用户在原工作区发起 Follow-up 增量迭代
  running --> stalled: 命中停滞检测或预算上限
  running --> failed: 不可恢复错误
```

### 2.2 持久化事件溯源与实时同步

- **追加式事件日志（`eventStore.js`）**：每个运行阶段、工具调用、编辑结果、测试回执、门禁审批、追问消息均以递增 `seq` 追加写入 `.ai-runs/<runId>/events.jsonl`。
- **确定性状态归约（`runReducer.js`）**：从事件流确定性折叠出当前任务快照（`status`、`plan`、`messages`、`followUps`、`reviewGeneration`、`patchSummary`、`latestVerificationReceipt`、`approvals`、`usage`、`trace`）。
- **前端实时流与降级（`CodingRunWorkbench.jsx`）**：优先使用 SSE（`GET /api/ai/tasks/:id/events/stream`）增量接收事件；断连时自动降级到带 `afterSeq` 游标的增量轮询，避免丢失中间事件或重复渲染。

---

## 3. 核心工程策略与设计方案

### 3.1 上下文工程与控本策略（Token & KV-Cache 优化）

| 策略 | 实现模块 | 设计方案与解决的问题 |
| :--- | :--- | :--- |
| **引用排序符号地图** | `backend/src/ai/context/repoMap.js` | 解析代码仓文件、导出符号与相互引用关系，按入度/相关性排序输出紧凑 Repo Map，让 Agent 首轮即定位核心入口，避免盲目全仓扫描。 |
| **项目规范自动注入** | `backend/src/ai/context/repoMap.js` | 自动发现并注入目标仓库根目录的 `AGENTS.md` / `CLAUDE.md` 工程约定，确保代码风格与约束一致。 |
| **阶段证据交接** | `backend/src/ai/context/exploreHandoff.js` | 将 Explore 阶段读取的关键文件、`contentHash` 与核心片段结构化交接给 Coding 阶段，使 Coding 首轮即可直接原子编辑，无需重复读取。并在 Plan Gate 批准后自动复检文件哈希防过期。 |
| **分阶段工具子预算** | `backend/src/ai/orchestration/runBudget.js` | 区分全局总预算（轮次/工具/耗时）与 Explore 子预算（`maxExploreToolCalls`），防止探索阶段耗尽全部调用额度；支持只读探索平滑收口并保留充足 Coding 预算。 |
| **观察结果压缩与缓存对齐** | `backend/src/ai/context/observationBudget.js` | 对长工具输出进行有界截断与摘要压缩（同时持久化完整测试回执不丢关键信息），并保持系统提示前缀稳定以提升模型 KV-Cache 命中率。 |

### 3.2 高可靠编辑与防漂移策略

| 策略 | 实现模块 | 设计方案与解决的问题 |
| :--- | :--- | :--- |
| **乐观锁 `contentHash`** | `backend/src/ai/tools/editEngine.js` | 编辑前校验文件当前哈希与 Explore/最近读取哈希是否一致，避免模型基于过时内容覆盖修改。 |
| **写前纯解析语法门禁** | `backend/src/ai/tools/editEngine.js` | 在内容落盘前对 JS / ESM / CJS / JSON 执行纯语法解析（不执行业务代码），拦截语法错误补丁，避免把坏文件写入工作区。 |
| **结构化自愈错误反馈** | `backend/src/ai/tools/editEngine.js` | 发生 `NO_MATCH` 或 `STALE_FILE` 时返回精确行号窗口与当前真实摘录，引导模型在下一轮精确修正而非盲目重试。 |
| **重复停滞检测** | `backend/src/ai/orchestration/loopDetector.js` | 追踪连续无效编辑与无工作区进展轮次，及时发出告警或收敛终止为 `stalled`，防止死循环烧 Token。 |

### 3.3 宿主机隔离验证与结构化自修复

| 策略 | 实现模块 | 设计方案与解决的问题 |
| :--- | :--- | :--- |
| **白名单验证配置** | `backend/src/ai/verification/verificationProfiles.js` | 仅允许执行预注册的验证 Profile（如 `unit`、`full`），拒绝模型拼接任意 Shell 命令。 |
| **Node 25 权限沙盒执行** | `backend/src/ai/verification/verifier.js` | 在最小化环境变量与 `--permission` 权限边界内执行测试，强制超时与输出上限，取消任务时立即终止子进程树。 |
| **测试回执绑定补丁哈希** | `backend/src/ai/verification/preCompletionChecklist.js` | 每份验证回执（`verificationReceipt`）绑定运行前后的 `patchHash`；若验证期间或之后发生任何文件修改，既有回执自动作废，杜绝“先测后改”。 |
| **结构化失败诊断驱动修复** | `backend/src/ai/context/failureSummary.js` | 从原始测试输出中提取失败测试名、报错文件与行号、断言期望/实际差异，注入 Repair 回合上下文，实现有针对性的定点修复而非盲猜重写。 |

### 3.4 安全隔离工作区与双因子交付门禁

| 策略 | 实现模块 | 设计方案与解决的问题 |
| :--- | :--- | :--- |
| **隔离工作区与路径白名单** | `backend/src/ai/workspace/workspaceManager.js`、`workspacePolicy.js` | 每次运行在独立隔离目录中创建 Git 工作副本，严格校验规范化真实路径与所有权标记，防止路径穿越、软链接逃逸及误改宿主机仓库；过滤敏感/受保护路径不进入模型可见 Diff。 |
| **双重绑定交付门禁** | `backend/src/ai/delivery/runDeliveryGate.js` | 交付预览与本地提交同时校验：`最新有效测试回执` + `PreCompletionChecklist 全绿` + `人工审批绑定当前 patchHash 与 reviewGeneration` + `父提交未变化`。 |
| **多轮追问与旧审批作废** | `backend/src/runtime/runController.js`、`runReducer.js` | 用户通过 `POST /api/ai/tasks/:id/followup` 在原隔离工作区追加需求时，自动递增 `reviewGeneration` 并清空旧代次交付审批，要求重新验证与确认。 |
| **默认不推送远端** | `backend/src/ai/delivery/prDeliveryAgent.js` | 本地提交默认只写入隔离分支 `ai-delivery/*`，绝不自动 `git push` 或创建远端 PR；远端操作需显式授权与提交哈希匹配校验。 |

### 3.5 可选经验记忆与量化评测体系

- **作用域隔离经验记忆（`backend/src/ai/memory/lessonMemoryStore.js`）**：按目标仓库与任务作用域存储精炼的成功/失败经验教训；**默认关闭**，仅在显式开启时注入，避免跨仓误导。
- **内置基准与隐藏验收套件**：
  - `fixtures/patchboard/`：25 个文件的完整全栈任务看板应用（Domain / Validation / Service / Routes / JSON Store / UI Components），自带 35 项公开单元测试。
  - `fixtures/coding-eval/acceptance/T01–T08`：8 套隐藏验收测试，覆盖单点修复、跨栈新增字段、分页排序、归档统计、状态流转等真实研发场景。
- **三臂对照消融评测（`codingEvalRunner.js`、`ablationRunner.js`）**：在同一隔离工作区基线下对比不同策略臂的通过率、工具调用次数、Token 消耗与耗时，并输出可供 `EvalDashboardPanel` 可视化的评测报告。

### 3.6 前端工作台与典型案例回放方案

- **Codex 风格交互设计（`CodingRunWorkbench.jsx`）**：极简对话线程 + 可折叠动作分组（探索/编辑/验证/修复）+ 右侧持久化 Diff 审阅抽屉（文件上下切换、增删行统计、C-quoted 路径解码）+ 底部多轮追问输入栏 + Web Speech API 语音输入（`useVoiceInput.js`）。
- **典型案例沙盒回放（`DemoThreadView.jsx` + `demoPlayback.js` + `demoScenarios.js` + `BeforeAfterModal.jsx`）**：
  - 点击「典型案例」将对应需求载入主输入框，提交按钮切换为 **`模拟执行`**，保留原实时草稿不覆盖；编辑文本或点击「切换实时执行」即时还原为 **`开始执行`**。
  - 内部采用显式 `mode: "live" | "demo"` 双模式隔离，`DemoThreadView.jsx` 零 `apiClient` / `EventSource` 导入；由纯函数 `projectDemoSnapshot(scenario, cursor)` 确定性投影任意时间线节点，支持 `1x/2x` 按真实录制间隔推进、任意节点点击跳转、阶段说明与技术细节展开、耗时瀑布图以及可交互「修改前后对比」弹窗。

---

## 4. 关键 API 接口一览

| 接口 | 方法 | 用途 |
| :--- | :--- | :--- |
| `/api/ai/config` | `GET` | 获取当前运行模式、默认目标仓库与可用外部仓库列表 |
| `/api/ai/tasks` | `GET` / `POST` | 查询历史任务列表 / 启动新的自主编程任务 |
| `/api/ai/tasks/:id` | `GET` | 获取指定任务的完整归约快照 |
| `/api/ai/tasks/:id/events` | `GET` | 按 `afterSeq` 增量拉取任务事件流（轮询降级通道） |
| `/api/ai/tasks/:id/events/stream` | `GET` | SSE 实时推送任务事件流 |
| `/api/ai/tasks/:id/approve` | `POST` | 审批计划门禁（`plan`）或交付门禁（`delivery`） |
| `/api/ai/tasks/:id/cancel` | `POST` | 取消运行中任务并清理活跃子进程 |
| `/api/ai/tasks/:id/followup` | `POST` | 在原隔离工作区发起多轮追问（递增 `reviewGeneration`） |
| `/api/ai/tasks/:id/delivery/preview` | `POST` | 生成交付预览、Diff 摘要与 `PreCompletionChecklist` 状态 |
| `/api/ai/tasks/:id/delivery/commit` | `POST` | 校验双因子门禁并在隔离分支执行本地提交 |
| `/api/ai/tasks/:id/artifacts/:name` | `GET` | 读取任务产物（如 `patch.diff` 等） |
| `/api/ai/eval/tasks` & `/api/ai/eval/reports` | `GET` | 查询评测任务集与历史评测/消融报告 |

---

## 5. 代码目录与核心模块位置索引

| 分层 | 目录 / 文件 | 核心职责 |
| :--- | :--- | :--- |
| **后端入口与路由** | `backend/src/server.js`、`backend/src/config.js`、`backend/src/routes/aiRoutes.js` | Express 服务启动、环境变量配置、REST 与 SSE 路由 |
| **持久运行时** | `backend/src/runtime/{runController,eventStore,runReducer,runStore,taskStore}.js` | 任务生命周期调度、事件日志落盘、状态归约与追问管理 |
| **核心编排与策略** | `backend/src/ai/orchestration/{codingRun,agentLoop,runBudget,loopDetector,executionPolicy}.js` | Explore/Coding/Verify/Repair 主循环、预算与停滞控制 |
| **上下文工程** | `backend/src/ai/context/{repoMap,exploreHandoff,observationBudget,failureSummary,retriever}.js` | 符号地图、规范加载、阶段交接、输出压缩、失败诊断 |
| **工具与编辑引擎** | `backend/src/ai/tools/{editEngine,fileTools,diffTool,verificationTool,toolRegistry}.js` | 原子编辑、语法门禁、文件检索、安全 Diff、工具注册 |
| **隔离验证引擎** | `backend/src/ai/verification/{verifier,verificationProfiles,preCompletionChecklist,nodeTestHarness}.js` | 白名单测试执行、Node 25 权限沙盒、完成前检查清单 |
| **工作区与交付门禁** | `backend/src/ai/workspace/{workspaceManager,workspacePolicy,targetResolver,fixtureBootstrap}.js`<br>`backend/src/ai/delivery/{runDeliveryGate,prDeliveryAgent}.js` | 隔离 Git 工作区、路径边界防护、双绑定交付门禁与分支提交 |
| **模型适配层** | `backend/src/ai/model/{modelClient,openaiCompatibleClient,messageCodec,retryPolicy}.js` | OpenAI-compatible 模型协议封装、消息编解码与重试策略 |
| **记忆与评测体系** | `backend/src/ai/memory/{lessonMemoryStore,changeMemoryStore}.js`<br>`backend/src/ai/evaluation/coding/{codingEvalRunner,ablationRunner,acceptanceRunner,metrics,taskManifest}.js` | 作用域经验记忆、隐藏验收执行、三臂消融基准评测 |
| **前端核心工作台** | `frontend/src/App.jsx`、`frontend/src/lib/apiClient.js`<br>`frontend/src/components/codingRun/{CodingRunWorkbench,UnifiedDiffView,TraceWaterfallPanel,EvalDashboardPanel,useVoiceInput,StudioIcons}.jsx` | 主工作区、Diff 审阅抽屉、耗时与用量瀑布图、评测看板、语音输入 |
| **前端案例回放** | `frontend/src/components/codingRun/{DemoThreadView,BeforeAfterModal}.jsx`<br>`frontend/src/components/codingRun/{demoPlayback,demoScenarios}.js` | 零 API 依赖沙盒回放、时间线控制、交互式修改前后对比 |
| **测试沙盒与脚本** | `fixtures/patchboard/`、`fixtures/coding-eval/acceptance/`、`scripts/{smokeAgent,smokeFullFlow}.js` | 内置 25 文件测试应用、T01–T08 隐藏验收套件、端到端冒烟脚本 |

---

## 6. 质量与验证基线

- **自动化测试**：`npm test` 覆盖 **28 个测试文件 / 328 项测试用例**（涵盖后端运行时、隔离工作区、语法门禁、权限沙盒验证、交付门禁、三臂消融评测、前端工作台与回放隔离回归）。
- **生产构建**：`npm run build`（Vite 生产打包至 `frontend/dist`）。
- **安全规范**：`.env`、`.env.local` 与 `key/` 始终位于 `.gitignore`，禁止提交至版本库。
