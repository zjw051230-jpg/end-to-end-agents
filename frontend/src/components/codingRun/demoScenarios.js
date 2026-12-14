const FIXED_TIME = "2026-04-18T09:30:00.000Z";
const requirements = {
  bugfix: "让 Issue 标题搜索不区分大小写，并补充单元测试",
  cross: "在表单、接口与列表支持 low / medium / high 优先级",
  vague: "现在任务列表数据多了不好找，看板用起来有点乱，帮我把列表查询和展示体验优化一下",
};

const diff = (path, before, after) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
const basePatch = (files, hash) => ({
  patchSummary: { changedFiles: files.map((file) => file.path), additions: files.length, deletions: files.length, patchHash: hash },
  patchText: files.map((file) => diff(file.path, file.before, file.after)).join(""),
  changedFiles: files.map((file) => file.path), additions: files.length, deletions: files.length,
});

function makeSteps(definitions, elapsedTimeline) {
  let seq = 1;
  const traceSpans = [];
  return definitions.map((item, index) => {
    const events = (item.events || []).map((event) => ({
      seq: seq++, timestamp: FIXED_TIME, ...event,
      ...(event.type === "verification.completed" ? { verificationId: event.verificationId || event.payload?.verificationId || event.payload?.receipt?.verificationId } : {}),
      payload: { ...(event.payload || {}) },
    }));
    const elapsedSec = elapsedTimeline[index];
    const phaseName = ({ explore: "探索", plan: "计划审批", coding: "编辑代码", repair: "修复代码", verify: "验证", delivery: "交付预览", followup: "发送追问", done: "模拟提交" })[item.phase] || "运行阶段";
    const receiptData = item.statePatch?.latestVerificationReceipt ?? item.events?.find((entry) => entry.type === "verification.completed")?.payload?.receipt;
    const verifyCount = receiptData?.testsPassed != null && receiptData?.testsExecuted != null
      ? `${receiptData.testsPassed}/${receiptData.testsExecuted}`
      : "通过";
    const timelineLabel = item.timelineLabel || (item.phase === "verify" ? `验证 ${verifyCount}` : item.phase === "delivery" ? (item.statePatch?.approvals?.delivery ? "审批通过" : "交付预览") : item.phase === "followup" ? "追问审批" : phaseName);
    const delayMs = index < definitions.length - 1 ? (elapsedTimeline[index + 1] - elapsedTimeline[index]) * 1000 : 0;
    const startOffsetMs = index === 0 ? 0 : elapsedTimeline[index - 1] * 1000;
    const durationMs = index === 0 ? 0 : (elapsedTimeline[index] - elapsedTimeline[index - 1]) * 1000;
    const isApprovalStep = Boolean(item.requiresGate) || events.some((entry) => entry.type === "approval.requested" || entry.type === "approval.granted");
    const kind = isApprovalStep ? "gate"
      : item.phase === "verify" ? "verification"
        : item.phase === "delivery" || item.phase === "done" ? "delivery"
          : ["explore", "coding", "repair", "followup"].includes(item.phase) ? "tool" : "model";
    traceSpans.push({
      spanId: `demo-span-${index + 1}`, kind, phase: item.phase, stage: item.phase, name: `${phaseName} · ${timelineLabel}`,
      startOffsetMs, durationMs,
      status: item.phase === "verify" && item.statePatch?.latestVerificationReceipt?.passed === false ? "failed" : "completed",
    });
    return {
      id: `step-${index}`, phase: item.phase, progressStage: item.progressStage || 1,
      elapsedSec, timelineLabel, delayMs, requiresGate: item.requiresGate || null,
      blockKind: item.blockKind || item.phase, events,
      statePatch: {
        status: undefined, plan: undefined, patchSummary: undefined, patchText: undefined, changedFiles: undefined,
        additions: undefined, deletions: undefined, latestVerificationReceipt: undefined, reviewGeneration: undefined,
        approvals: undefined, pendingGate: undefined, spans: undefined, timeline: undefined, usage: undefined,
        ...(item.statePatch || {}),
        trace: { totalDurationMs: elapsedSec * 1000, spans: traceSpans.map((span) => ({ ...span })) },
      },
      judgeNote: item.judgeNote || { headline: "演示阶段", summary: "展示确定性演示步骤。", mechanism: "本步骤由本地静态事件投影生成，不访问网络。", moduleRef: "frontend/src/components/codingRun/demoScenarios.js", highlight: "可逐步回放并确定性倒退。" },
    };
  });
}

const plan = (summary, candidateFiles, risks = ["变更限制在演示列出的文件内"]) => ({ summary, steps: ["读取相关实现与测试", "按最小范围修改并复核", "运行完整验证并审阅交付"], candidateFiles, verificationStrategy: ["Host Node 25 --permission 沙盒 full 回归"], risks });
const note = (headline, summary, mechanism, moduleRef, highlight) => ({ headline, summary, mechanism, moduleRef, highlight });
const event = (type, payload = {}) => ({ type, payload });
const action = (tool, relativePath, additions = 1, deletions = 1) => event("tool.completed", { tool, relativePath, additions, deletions });
const receipt = (verificationId, passed, testsPassed, testsExecuted, durationMs, patchHash) => ({ verificationId, passed, testsPassed, testsExecuted, durationMs, profileId: "full", patchHash, timestamp: FIXED_TIME });

const bugPatch = basePatch([
  { path: "src/services/issueService.js", before: 'issue.title.includes(query)', after: 'issue.title.toLowerCase().includes(query.toLowerCase())' },
  { path: "tests/services/issueService.test.js", before: 'expect(search("BUG")).toHaveLength(0)', after: 'expect(search("BUG")).toHaveLength(1)' },
], "demo-patch-bugfix-v1");
const crossPatchV1 = basePatch([
  { path: "src/domain/issue.js", before: "const ISSUE_FIELDS = [\"title\", \"status\"]", after: "const ISSUE_FIELDS = [\"title\", \"priority\", \"status\"]" },
  { path: "src/domain/validation.js", before: "validate title and status", after: "validate title, status, and priority" },
  { path: "src/services/issueService.js", before: "create issue without priority", after: "create issue with default high priority" },
  { path: "src/routes/issues.js", before: "accept title and status", after: "accept title, status, and priority" },
  { path: "public/components/issueList.js", before: "render issue title", after: "render title and priority badge" },
], "demo-patch-cross-v1-defective");
const crossPatchV2 = basePatch([
  { path: "src/domain/issue.js", before: "const ISSUE_FIELDS = [\"title\", \"status\"]", after: "const ISSUE_FIELDS = [\"title\", \"status\", \"priority\"]" },
  { path: "src/domain/validation.js", before: "validate title and status", after: "validate title, status, and priority with low/medium/high bounds" },
  { path: "src/services/issueService.js", before: "create issue without priority", after: "create issue with default medium priority" },
  { path: "src/routes/issues.js", before: "accept title and status", after: "accept title, status, and priority" },
  { path: "public/components/issueList.js", before: "render issue title", after: "render title and priority badge" },
  { path: "tests/domain/issueValidation.test.js", before: "expect title and status fields", after: "expect ordered priority field and reject invalid priority" },
], "demo-patch-cross-v2-repaired");
const vaguePatch = basePatch([
  { path: "src/services/projectService.js", before: "count all issues", after: "count active issues and return archivedIssues" },
  { path: "tests/services/projectService.test.js", before: "expect total issue count", after: "expect active and archived issue counts" },
  { path: "src/routes/projects.js", before: "get project summary", after: "get project summary with includeArchived option" },
  { path: "tests/api/routes.test.js", before: "request project summary", after: "request archived count with includeArchived=true" },
], "demo-patch-vague-v2");
const vagueGen1Patch = basePatch([
  { path: "src/services/projectService.js", before: "count all issues", after: "count active issues and return archivedIssues" },
  { path: "tests/services/projectService.test.js", before: "expect total issue count", after: "expect active and archived issue counts" },
], "demo-patch-vague-v1");

export const DEMO_SCENARIOS = [
  {
    id: "demo-bugfix", title: "演示 1 · 精准修复", subtitle: "搜索忽略大小写", requirement: requirements.bugfix,
    beforeAfter: {
      editStepIndex: 2,
      productComparison: { title: "Issue 搜索", before: { query: "BUG", results: ["暂无匹配任务"], behavior: "区分大小写" }, after: { query: "BUG", results: ["Fix login BUG"], behavior: "忽略大小写" } },
      evidenceComparison: { beforeLabel: "修改前", beforeSummary: "标题查询直接按原始字符串匹配。", beforeSnippet: 'issue.title.includes(query)', beforeTestsText: "BUG 无法命中 bug 标题", afterLabel: "修改后", afterSummary: "查询双方统一转为小写再匹配。", afterSnippet: 'issue.title.toLowerCase().includes(query.toLowerCase())', afterTestsText: "40/40 通过 · 276 ms", testExpansionNote: "完整回归验证 40/40 通过。" },
    },
    steps: makeSteps([
      { phase: "explore", progressStage: 1, events: [event("user.message", { text: requirements.bugfix }), event("tool.completed", { tool: "read_repo_map", relativePath: "repoMap.js", ordering: "引用排序符号地图" }), event("tool.completed", { tool: "read_file", relativePath: "src/services/issueService.js" }), event("tool.completed", { tool: "read_file", relativePath: "tests/services/issueService.test.js", contentHash: "sha256:issue-service-explored" })], judgeNote: note("先定位搜索入口", "Explore 已定位服务实现与对应单测。", "读取 repoMap.js 的引用排序符号地图，并以 contentHash 固定后续编辑基线。", "src/services/issueService.js · tests/services/issueService.test.js", "编辑将复用已校验 contentHash。") },
      { phase: "plan", blockKind: "plan", progressStage: 1, requiresGate: "plan", statePatch: { status: "awaiting_plan_approval", plan: plan("修复 Issue 标题搜索大小写敏感问题", ["src/services/issueService.js", "tests/services/issueService.test.js"]) }, events: [event("plan.generated", { plan: plan("修复 Issue 标题搜索大小写敏感问题", ["src/services/issueService.js", "tests/services/issueService.test.js"]) }), event("approval.requested", { gate: "plan" })], judgeNote: note("计划等待人工批准", "计划列明修改文件、验证方式与风险。", "Plan Gate 暂停执行，只有人工点击「批准并执行」后才会进入 Coding。", "run.plan · approval.requested", "范围限定为服务逻辑和对应单测。") },
      { phase: "coding", progressStage: 2, statePatch: { ...bugPatch, status: "running", reviewGeneration: 1 }, events: [action("edit_file", "src/services/issueService.js"), action("edit_file", "tests/services/issueService.test.js"), event("edit.guard_passed", { engine: "editEngine.js", syntaxGate: "write-before-parse" })], judgeNote: note("按探索基线原子编辑", "两处改动通过写前纯解析语法门禁。", "复用 Explore 校验通过的 contentHash；editEngine.js 在写入前解析编辑内容。", "frontend/src/.../editEngine.js", "补丁只修改搜索比较和回归断言。") },
      { phase: "verify", blockKind: "verify", progressStage: 3, statePatch: { status: "verified", latestVerificationReceipt: receipt("v1", true, 40, 40, 276, bugPatch.patchSummary.patchHash) }, events: [event("verification.completed", { verificationId: "v1", reviewGeneration: 1, receipt: receipt("v1", true, 40, 40, 276, bugPatch.patchSummary.patchHash) })], judgeNote: note("完整回归通过", "宿主机 Node 25 权限沙盒报告 40/40 通过。", "full profile 在隔离权限下执行，回执携带 patchHash，保证结果绑定当前补丁。", "verification receipt · v1", "40/40 · 276 ms。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 3, requiresGate: "delivery", statePatch: { status: "awaiting_delivery_approval", pendingGate: { gate: "delivery", patchHash: bugPatch.patchSummary.patchHash }, timeline: [{ timestamp: FIXED_TIME, label: "PreCompletionChecklist 全绿" }] }, events: [event("delivery.preview_ready", { patchHash: bugPatch.patchSummary.patchHash, reviewGeneration: 1, checklist: { ready: true } }), event("approval.requested", { gate: "delivery", patchHash: bugPatch.patchSummary.patchHash })], judgeNote: note("交付预览待审批", "交付清单全绿，等待人工点击「批准提交」。", "预览、验证回执与当前 patchHash 一致后才允许模拟提交。", "PreCompletionChecklist · delivery gate", "演示不会触发真实 Git。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 4, statePatch: { status: "delivery_approved", pendingGate: null, reviewGeneration: 1, approvals: { delivery: { decision: "approve", patchHash: bugPatch.patchSummary.patchHash, reviewGeneration: 1 } } }, events: [event("approval.granted", { gate: "delivery", patchHash: bugPatch.patchSummary.patchHash, reviewGeneration: 1 })], judgeNote: note("审批与补丁绑定", "第 1 代审批同时绑定 patchHash 与 reviewGeneration。", "双重绑定令审批只对当前审阅代次和内容有效。", "approvals.delivery", "隔离提交操作已解锁。") },
      { phase: "done", blockKind: "done", progressStage: 4, statePatch: { status: "committed", isCompleted: true, usage: { totalTokens: 558, baselineTokens: 1000, tokenChangePercent: -44.2, kvCacheHitRatePercent: 73.1 }, timeline: [{ timestamp: FIXED_TIME, label: "隔离分支提交（模拟）" }] }, events: [event("delivery.committed", { mode: "simulation", branch: "demo/issue-search-case-insensitive", patchHash: bugPatch.patchSummary.patchHash })], judgeNote: note("演示提交完成", "隔离分支提交仅作模拟，展示实测提效指标。", "流程结束于本地投影，不执行 Git 命令；Token 降低 44.2%，KV-Cache 命中率 73.1%。", "delivery simulation · usage", "Token −44.2% · KV-Cache 73.1%。") },
    ], [0, 2, 4, 7, 10, 12, 14]),
  },
  {
    id: "demo-cross-stack", title: "演示 2 · 跨栈自修复", subtitle: "新增任务优先级", requirement: "在表单、接口与列表支持 low / medium / high 优先级",
    beforeAfter: {
      editStepIndex: 2,
      productComparison: { title: "任务优先级", before: { form: "无优先级字段", list: "仅显示标题与状态" }, after: { form: "low / medium / high", list: "显示优先级标记" } },
      evidenceComparison: { beforeLabel: "修改前", beforeSummary: "Issue 模型未定义 priority，创建表单和列表也无法呈现。", beforeSnippet: "const ISSUE_FIELDS = [\"title\", \"status\"]", beforeTestsText: "40/42 通过：字段键序与默认值断言失败", afterLabel: "修复后", afterSummary: "Domain、校验、服务、API 与 UI 一起支持优先级。", afterSnippet: "const ISSUE_FIELDS = [\"title\", \"status\", \"priority\"]", afterTestsText: "44/44 通过 · 312 ms", testExpansionNote: "首轮 40/42：2 条失败来自 ISSUE_FIELDS 键序与默认值；补齐键序并新增 2 条优先级边界测试后，测试总数从 42 增至 44，二轮 44/44 通过。" },
    },
    steps: makeSteps([
      { phase: "explore", progressStage: 1, events: [event("tool.completed", { tool: "read_repo_map", relativePath: "repoMap.js" }), event("tool.completed", { tool: "explore.budget_reached", budget: "maxExploreToolCalls", codingReservedToolCalls: 34 })], judgeNote: note("探索预算平滑收口", "Explore 到达子预算后停止，保留 34+ 工具额度给 Coding。", "阶段预算独立于总工具额度，避免探索耗尽后续实现空间。", "repoMap.js · maxExploreToolCalls", "Coding 仍有 34+ 次工具调用额度。") },
      { phase: "plan", blockKind: "plan", progressStage: 1, requiresGate: "plan", statePatch: { status: "awaiting_plan_approval", plan: plan("贯通任务优先级数据链路", ["src/domain/issue.js", "src/domain/validation.js", "src/services/issueService.js", "src/routes/issues.js", "public/components/issueList.js"], ["保持默认优先级与字段序列兼容"]) }, events: [event("plan.generated", { layers: ["Domain", "Validation", "Service", "API", "UI"] }), event("approval.requested", { gate: "plan" })], judgeNote: note("跨五层计划待确认", "计划覆盖 Domain、Validation、Service、API 和 UI。", "变更前先展示字段默认值、接口输入与列表呈现的完整传播路径。", "issue.js → validation.js → issueService.js → issues.js → issueList.js", "等待人工批准并执行。") },
      { phase: "coding", progressStage: 2, statePatch: { ...crossPatchV1, status: "running", reviewGeneration: 1 }, events: [action("edit_file", "src/domain/issue.js"), action("edit_file", "src/domain/validation.js"), action("edit_file", "src/services/issueService.js"), action("edit_file", "src/routes/issues.js"), action("edit_file", "public/components/issueList.js")], judgeNote: note("并行贯通五层实现", "首轮优先级实现含字段顺序和默认值缺陷。", "首轮补丁将 priority 放在 status 前且默认值错误，验证会定位这两个边界问题。", "Patchboard issue stack", "首轮补丁等待验证。") },
      { phase: "verify", blockKind: "verify", progressStage: 3, statePatch: { status: "verification_failed", latestVerificationReceipt: receipt("v1", false, 40, 42, 298, crossPatchV1.patchSummary.patchHash) }, events: [event("verification.completed", { verificationId: "v1", reviewGeneration: 1, receipt: receipt("v1", false, 40, 42, 298, crossPatchV1.patchSummary.patchHash), failedTests: ["tests/domain/issueValidation.test.js · ISSUE_FIELDS 键序", "tests/domain/issueValidation.test.js · 默认值"] })], judgeNote: note("首轮验证发现回归", "40/42 通过，失败集中于 ISSUE_FIELDS 键序与默认值。", "失败回执绑定 v1 和当前补丁，精确指向领域字段约束。", "tests/domain/issueValidation.test.js", "失败为可诊断的契约差异。") },
      { phase: "repair", blockKind: "repair", progressStage: 3, events: [event("failure.diagnosed", { module: "failureSummary.js", failedTests: ["issueValidation: ISSUE_FIELDS 键序", "issueValidation: 默认值"], stackLine: 42, assertionDiff: "expected priority after status; got priority before status" }), event("repair.started", { round: 1 })], judgeNote: note("结构化诊断启动修复", "failureSummary.js 提取失败测试、行号与断言差异。", "根因是字段键序契约和默认值边界；进入 Repair Round 1。", "failureSummary.js · Repair Round 1", "定位到 ISSUE_FIELDS 顺序。") },
      { phase: "repair", blockKind: "repair", progressStage: 3, statePatch: { ...crossPatchV2, status: "running" }, events: [action("edit_file", "src/domain/issue.js"), action("edit_file", "tests/domain/issueValidation.test.js", 2, 0), event("repair.completed", { round: 1, testCount: "42 → 44", fieldOrder: ["title", "status", "priority"] })], judgeNote: note("修正字段顺序并补边界测试", "修复字段序列，新增 2 条优先级边界测试。", "修复后的 v2 补丁包含测试文件并通过新增边界用例验证。", "src/domain/issue.js · tests/domain/issueValidation.test.js", "42 → 44 tests。") },
      { phase: "verify", blockKind: "verify", progressStage: 3, statePatch: { status: "verified", latestVerificationReceipt: receipt("v2", true, 44, 44, 312, crossPatchV2.patchSummary.patchHash) }, events: [event("verification.completed", { verificationId: "v2", reviewGeneration: 1, receipt: receipt("v2", true, 44, 44, 312, crossPatchV2.patchSummary.patchHash) })], judgeNote: note("二轮验证全绿", "v2 沙盒回归 44/44 通过。", "修复回合后重新运行 full profile，验证回执以 v2 标识。", "verification receipt · v2", "44/44 · 312 ms。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 4, requiresGate: "delivery", statePatch: { status: "awaiting_delivery_approval", pendingGate: { gate: "delivery", patchHash: crossPatchV2.patchSummary.patchHash }, reviewGeneration: 1 }, events: [event("delivery.preview_ready", { patchHash: crossPatchV2.patchSummary.patchHash, reviewGeneration: 1, checklist: { ready: true } }), event("approval.requested", { gate: "delivery", patchHash: crossPatchV2.patchSummary.patchHash })], judgeNote: note("新补丁等待交付审批", "完整 Diff 与验证结果已就绪。", "交付门绑定修复后补丁，审批后可查看修改前后优先级交互。", "delivery preview · v2", "人工审批仍是提交前置条件。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 4, statePatch: { status: "verified", pendingGate: null, approvals: { delivery: { decision: "approve", patchHash: crossPatchV2.patchSummary.patchHash, reviewGeneration: 1 } } }, events: [event("approval.granted", { gate: "delivery", patchHash: crossPatchV2.patchSummary.patchHash, reviewGeneration: 1 }), event("run.verified", { summary: "跨栈优先级变更已就绪" })], judgeNote: note("跨栈交付已就绪", "审批通过，可检查完整多文件 Diff 和前后交互。", "本地演示快照保留审批哈希、代次与最终验证证据。", "Patchboard priority comparison", "交付流程已完成，未执行真实提交。") },
    ], [0, 2, 4, 6, 8, 10, 12, 14, 16]),
  },
  {
    id: "demo-vague-followup", title: "演示 3 · 模糊收敛+追问", subtitle: "看板查询体验优化", requirement: requirements.vague,
    beforeAfter: {
      editStepIndex: 2,
      productComparison: { title: "归档任务统计", before: { activeCount: "包含归档任务", archivedCount: "未单独显示", query: "无 includeArchived 参数" }, after: { activeCount: "默认排除归档", archivedCount: "单独返回", query: "includeArchived=true 可查询归档计数" } },
      evidenceComparison: { beforeLabel: "修改前", beforeSummary: "列表统计混合活跃和归档任务，查询边界不明确。", beforeSnippet: "count all issues", beforeTestsText: "38/38 通过 · 第一代审批待提交", afterLabel: "追问扩展后", afterSummary: "默认统计排除归档，并提供 includeArchived 查询归档计数。", afterSnippet: "includeArchived=true", afterTestsText: "40/40 通过 · 第二代补丁", testExpansionNote: "第一代 38/38 通过后，追问扩大 API 范围并使 reviewGeneration 从 1 升至 2，旧审批作废；第二轮 40/40 通过。" },
    },
    steps: makeSteps([
      { phase: "explore", progressStage: 1, events: [event("user.message", { text: requirements.vague }), event("tool.completed", { tool: "read_repo_map", relativePath: "repoMap.js" }), event("tool.completed", { tool: "read_file", relativePath: "src/services/projectService.js" }), event("tool.completed", { tool: "read_file", relativePath: "tests/services/projectService.test.js" })], judgeNote: note("从模糊诉求提取范围", "探索汇总统计与现有项目服务测试，识别归档任务边界。", "从可验证的列表查询问题收敛范围，不把“看板有点乱”扩展成无关 UI 重做。", "src/services/projectService.js", "需求先收敛，再计划。") },
      { phase: "plan", blockKind: "plan", progressStage: 1, requiresGate: "plan", statePatch: { status: "awaiting_plan_approval", plan: { ...plan("收敛看板查询与归档统计范围", ["src/services/projectService.js", "tests/services/projectService.test.js"]), assumptions: ["默认汇总排除已归档任务", "归档任务通过 archivedIssues 单独返回"], outOfScope: ["不重做看板布局", "暂不增加通用分页或排序参数"] } }, events: [event("plan.generated", { assumptions: ["默认排除归档", "单独返回 archivedIssues"], outOfScope: ["不重做看板布局", "不增加通用分页排序"] }), event("approval.requested", { gate: "plan" })], judgeNote: note("明确假设与暂不修改项", "计划公开范围约定和 outOfScope，等待人工拍板。", "显式假设把“优化体验”收敛为归档统计；排除布局重做和分页排序，控制自主修改范围。", "plan.assumptions · plan.outOfScope", "范围边界可审阅。") },
      { phase: "coding", progressStage: 2, statePatch: { ...vagueGen1Patch, status: "running", reviewGeneration: 1 }, events: [action("edit_file", "src/services/projectService.js"), action("edit_file", "tests/services/projectService.test.js")], judgeNote: note("按约定范围实现汇总", "默认汇总排除归档任务，并返回 archivedIssues。", "仅修改项目服务及对应单测，保持计划约定的查询边界。", "src/services/projectService.js", "第一代补丁建立统计行为。") },
      { phase: "verify", blockKind: "verify", progressStage: 3, statePatch: { status: "verified", latestVerificationReceipt: receipt("v1", true, 38, 38, 248, vagueGen1Patch.patchSummary.patchHash) }, events: [event("verification.completed", { verificationId: "v1", reviewGeneration: 1, receipt: receipt("v1", true, 38, 38, 248, vagueGen1Patch.patchSummary.patchHash) })], judgeNote: note("第一轮验证通过", "第一代变更 38/38 通过。", "验证回执锁定第一代补丁，为交付审阅建立明确基线。", "verification receipt · v1", "38/38 · 248 ms。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 4, statePatch: { status: "delivery_approved", reviewGeneration: 1, approvals: { delivery: { decision: "approve", patchHash: vagueGen1Patch.patchSummary.patchHash, reviewGeneration: 1 } }, pendingGate: null }, events: [event("approval.granted", { gate: "delivery", patchHash: vagueGen1Patch.patchSummary.patchHash, reviewGeneration: 1 })], judgeNote: note("第一代交付已批准", "第一代审批有效且绑定 generation 1。", "先生成真实前置审批状态，下一步追问将展示审批代次失效。", "approvals.delivery · generation 1", "旧审批当前有效。") },
      { phase: "followup", blockKind: "followup", progressStage: 2, requiresGate: "followup", statePatch: { status: "running", reviewGeneration: 2, approvals: {}, pendingGate: { gate: "followup" }, latestVerificationReceipt: null }, events: [event("run.followup", { instruction: "顺便支持按 includeArchived=true 参数查询已归档计数，并补齐 API 测试", previousReviewGeneration: 1, reviewGeneration: 2, invalidatedApproval: { patchHash: vagueGen1Patch.patchSummary.patchHash, reviewGeneration: 1 } }), event("approval.invalidated", { gate: "delivery", reason: "reviewGeneration changed", from: 1, to: 2, previousPatchHash: vagueGen1Patch.patchSummary.patchHash })], judgeNote: note("追问使旧审批自动作废", "新增 includeArchived API 行为，reviewGeneration 从 1 升到 2。", "run.followup 扩展原范围；代次递增清空第一代交付审批，避免旧审批覆盖新补丁。", "run.followup · approval.invalidated", "generation 1 → 2。") },
      { phase: "coding", progressStage: 2, statePatch: { ...vaguePatch, status: "running", reviewGeneration: 2, approvals: {}, pendingGate: null }, events: [action("edit_file", "src/routes/projects.js"), action("edit_file", "tests/api/routes.test.js")], judgeNote: note("同一工作区增量编辑", "保留服务改动，增加 includeArchived 路由和 API 测试。", "第二代补丁叠加在第一代隔离工作区上，只增加明确追问要求。", "src/routes/projects.js · tests/api/routes.test.js", "服务层改动完整保留。") },
      { phase: "verify", blockKind: "verify", progressStage: 3, statePatch: { status: "verified", latestVerificationReceipt: receipt("v2", true, 40, 40, 264, vaguePatch.patchSummary.patchHash) }, events: [event("verification.completed", { verificationId: "v2", reviewGeneration: 2, receipt: receipt("v2", true, 40, 40, 264, vaguePatch.patchSummary.patchHash) })], judgeNote: note("第二轮验证通过", "扩展后的第二代补丁 40/40 通过。", "v2 回执验证服务统计与 API 查询两部分，测试从 38 增至 40。", "verification receipt · v2", "38/38 → 40/40 · 264 ms。") },
      { phase: "delivery", blockKind: "delivery", progressStage: 4, statePatch: { status: "awaiting_delivery_approval", reviewGeneration: 2, pendingGate: { gate: "delivery", patchHash: vaguePatch.patchSummary.patchHash }, approvals: {} }, events: [event("delivery.preview_ready", { patchHash: vaguePatch.patchSummary.patchHash, reviewGeneration: 2, checklist: { ready: true }, tests: "38/38 → 40/40" })], judgeNote: note("第二代交付预览就绪", "新预览展示范围扩展及 38/38 → 40/40 验证变化。", "第二代 patchHash 与 generation 2 对齐，第一代交付审批不再适用。", "delivery preview · generation 2", "等待新一代人工审批。") },
    ], [0, 2, 4, 6, 8, 10, 12, 14, 16]),
  },
];

export default DEMO_SCENARIOS;
