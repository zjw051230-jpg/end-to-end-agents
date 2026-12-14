// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { projectDemoSnapshot } from "./demoPlayback";
import {
  approveRunGate,
  cancelRun,
  deliveryCommit,
  deliveryPreview,
  fetchArtifactContent,
  fetchEvalReports,
  fetchEvalTasks,
  fetchRunEvents,
  fetchTask,
  fetchTasks,
  submitAutonomousRun,
  submitRunFollowup,
  submitTask,
  fetchConfig,
} from "../../lib/apiClient";
import { CodingRunWorkbench, groupThreadActions, updateRunFromEvent } from "./CodingRunWorkbench";
import { UnifiedDiffView } from "./UnifiedDiffView";
import { TraceWaterfallPanel } from "./TraceWaterfallPanel";
import { DEMO_SCENARIOS } from "./demoScenarios";
import { EvalDashboardPanel } from "./EvalDashboardPanel";
import { App, getTargetLabel } from "../../App";

vi.mock("../../lib/apiClient", () => ({
  approveRunGate: vi.fn(),
  cancelRun: vi.fn(),
  deliveryCommit: vi.fn(),
  deliveryPreview: vi.fn(),
  fetchEvalReports: vi.fn(),
  fetchEvalTasks: vi.fn(),
  fetchConfig: vi.fn(),
  fetchArtifactContent: vi.fn(),
  fetchRunEvents: vi.fn(),
  fetchTask: vi.fn(),
  fetchTasks: vi.fn(),
  getRunEventsUrl: vi.fn((runId) => `/api/ai/tasks/${runId}/events`),
  submitAutonomousRun: vi.fn(),
  submitRunFollowup: vi.fn(),
  submitTask: vi.fn(),
}));

function createRun(overrides = {}) {
  return {
    id: "run-001",
    kind: "coding_run",
    requirement: "Add a compact delivery summary",
    status: "awaiting_plan_approval",
    plan: {
      summary: "Update the delivery summary view.",
      steps: ["Inspect the current delivery components", "Add the summary row"],
      candidateFiles: ["src/delivery/Summary.jsx"],
      verificationStrategy: ["Run the registered frontend checks"],
      risks: ["Keep the existing response shape stable"],
    },
    usage: { turns: 0, toolCalls: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 },
    ...overrides,
  };
}

function MockEventSource() {
  const sources = [];
  class Source {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      sources.push(this);
    }
    addEventListener(type, listener) {
      this.listeners[type] = [...(this.listeners[type] || []), listener];
    }
    emit(type, event) {
      (this.listeners[type] || []).forEach((listener) => listener({ data: JSON.stringify(event) }));
    }
    close() {
      this.closed = true;
    }
  }
  Source.sources = sources;
  return Source;
}

function clickDemoPreset(title) {
  const buttons = screen.getAllByRole("button", { name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
  fireEvent.click(buttons.at(-1));
  const simulate = screen.queryByRole("button", { name: /模拟执行/ });
  if (simulate) {
    if (simulate.disabled) fireEvent.submit(simulate.closest("form"));
    else fireEvent.click(simulate);
  }
}

function armComposerPreset(title) {
  const region = within(screen.getByLabelText("评委演示预设"));
  const button = region.getAllByRole("button").find((candidate) => candidate.textContent.includes(title));
  fireEvent.click(button);
}

describe("CodingRunWorkbench", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    fetchTasks.mockResolvedValue({ tasks: [] });
    fetchConfig.mockRejectedValue(new Error("config unavailable"));
    fetchRunEvents.mockResolvedValue({ events: [] });
    fetchTask.mockResolvedValue({ task: createRun() });
    deliveryPreview.mockResolvedValue({ delivery: null });
    fetchEvalTasks.mockResolvedValue({ tasks: [] });
    fetchEvalReports.mockResolvedValue({ reports: [] });
    approveRunGate.mockResolvedValue({ run: createRun({ status: "running", pendingGate: null }) });
    cancelRun.mockResolvedValue({ run: createRun({ status: "cancelled" }) });
    deliveryCommit.mockResolvedValue({ task: createRun({ status: "committed" }), delivery: { status: "committed" } });
    submitTask.mockResolvedValue({ task: { id: "legacy-task" } });
    submitRunFollowup.mockResolvedValue({ run: createRun({ status: "running" }) });
  });

  test("opens the Focus Composer with four starter cards and expandable run settings", async () => {
    render(<CodingRunWorkbench />);

    expect(screen.getByRole("region", { name: "新建任务" })).toBeTruthy();
    const requirement = screen.getByLabelText("Autonomous requirement");
    const examples = [
      ["搜索忽略大小写", "让 Issue 标题搜索不区分大小写，并补充单元测试"],
      ["新增任务优先级", "在表单、接口与列表支持 low / medium / high 优先级"],
      ["列表分页与排序", "为任务列表增加分页参数以及按标题或创建时间排序"],
      ["统计排除归档", "汇总统计默认排除已归档任务，并单独返回归档计数"],
    ];
    expect(screen.getByLabelText("任务示例").querySelectorAll("button")).toHaveLength(4);
    examples.forEach(([title, text]) => {
      fireEvent.click(screen.getByRole("button", { name: title }));
      expect(requirement.value).toBe(text);
    });
    const selectedStarter = screen.getByRole("button", { name: "统计排除归档" });
    expect(selectedStarter.classList.contains("selected")).toBe(true);
    fireEvent.change(requirement, { target: { value: "手动编辑任务" } });
    expect(selectedStarter.classList.contains("selected")).toBe(false);

    const settingsButton = screen.getByRole("button", { name: /运行设置/ });
    expect(settingsButton.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("目标仓库")).toBeNull();
    fireEvent.click(settingsButton);
    expect(settingsButton.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText("目标仓库")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "执行前确认计划" }).checked).toBe(true);
    expect(screen.getByRole("checkbox", { name: "提交前确认变更" }).checked).toBe(true);
  });

  test("preset selection arms the composer, and edits or starter actions disarm it without AI calls", async () => {
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(1));
    const apiCalls = [fetchTask, fetchRunEvents, deliveryPreview, fetchArtifactContent, submitAutonomousRun, submitRunFollowup, approveRunGate, cancelRun, deliveryCommit];
    const baseline = apiCalls.map((fn) => fn.mock.calls.length);
    const requirement = screen.getByLabelText("Autonomous requirement");
    const presetButtons = within(screen.getByRole("region", { name: "评委演示预设" })).getAllByRole("button");
    DEMO_SCENARIOS.forEach((scenario, index) => {
      fireEvent.click(presetButtons[index]);
      expect(requirement.value).toBe(scenario.requirement);
      expect(presetButtons[index].getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: /模拟执行/ })).toBeTruthy();
      expect(screen.getByRole("status").textContent).toContain("不耗 API 额度");
      fireEvent.change(requirement, { target: { value: `${scenario.requirement} 手动调整` } });
      expect(screen.getByRole("button", { name: /开始执行/ })).toBeTruthy();
      expect(presetButtons[index].getAttribute("aria-pressed")).toBe("false");
    });
    fireEvent.click(presetButtons[0]);
    fireEvent.click(screen.getByRole("button", { name: "切回真实执行" }));
    expect(screen.getByRole("button", { name: /开始执行/ })).toBeTruthy();
    fireEvent.click(presetButtons[0]);
    fireEvent.click(screen.getByRole("button", { name: "统计排除归档" }));
    expect(requirement.value).toBe("汇总统计默认排除已归档任务，并单独返回归档计数");
    expect(screen.getByRole("button", { name: /开始执行/ })).toBeTruthy();
    expect(apiCalls.map((fn) => fn.mock.calls.length)).toEqual(baseline);
  });

  test("simulated submit auto-plays offline and timeline scrubbing updates judge notes", async () => {
    render(<CodingRunWorkbench />);
    const preset = within(screen.getByRole("region", { name: "评委演示预设" })).getByRole("button", { name: /演示 1 · 精准修复/ });
    fireEvent.click(preset);
    fireEvent.click(screen.getByRole("button", { name: /模拟执行/ }));
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "录像时间线" })).toBeTruthy();
    expect(screen.getByText("正在回放录像")).toBeTruthy();
    expect(submitAutonomousRun).not.toHaveBeenCalled();
    const nodes = within(screen.getByRole("navigation", { name: "录像时间线" })).getAllByRole("button");
    fireEvent.click(nodes[4]);
    expect(screen.getByText(DEMO_SCENARIOS[0].steps[4].judgeNote.headline)).toBeTruthy();
    expect(screen.getByText(/步骤 5 \/ 7/)).toBeTruthy();
  });

  test("Command or Control plus Enter starts the armed preset locally", () => {
    render(<CodingRunWorkbench />);
    fireEvent.click(within(screen.getByRole("region", { name: "评委演示预设" })).getByRole("button", { name: /演示 2 · 跨栈自修复/ }));
    fireEvent.keyDown(screen.getByLabelText("Autonomous requirement"), { key: "Enter", ctrlKey: true });
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    expect(screen.getByText("正在回放录像")).toBeTruthy();
    expect(submitAutonomousRun).not.toHaveBeenCalled();
  });

  test("uses Patchboard for an implicit target repository label", () => {
    expect(getTargetLabel({ targetRepoExplicit: false, targetRepoPath: "/workspace/conduit-realworld-example-app" }, "autonomous")).toBe("Patchboard");
    expect(getTargetLabel({ targetRepoPath: "/workspace/demo" }, "autonomous")).toBe("Patchboard");
    expect(getTargetLabel({ targetRepoExplicit: true, targetRepoPath: "/workspace/demo" }, "autonomous")).toBe("demo");
    expect(getTargetLabel({ targetRepoExplicit: false, targetRepoPath: "/workspace/demo" }, "legacy")).toBe("demo");
    expect(getTargetLabel({}, "legacy")).toBe("Target not configured");
  });

  test("groupThreadActions collapses exploration, edits, and verification into readable groups", () => {
    const groups = groupThreadActions([
      { seq: 1, type: "tool.completed", payload: { tool: "read_file", path: "src/a.js", durationMs: 80 } },
      { seq: 2, type: "tool.completed", payload: { tool: "search_code", query: "summary", durationMs: 20 } },
      { seq: 3, type: "tool.completed", payload: { tool: "edit_file", path: "src/a.js", additions: 5, deletions: 1 } },
      { seq: 4, type: "tool.completed", payload: { tool: "create_file", path: "src/b.js", additions: 3 } },
      { seq: 5, type: "verification.completed", payload: { passed: true, receipt: { passed: true, profileId: "full", testsPassed: 40, testsExecuted: 40, durationMs: 276 } } },
    ]);

    expect(groups.map((group) => group.type)).toEqual(["explore", "edit", "verify"]);
    expect(groups[0].events).toHaveLength(2);
    expect(groups[0].summary).toBe("探索了 1 个文件 · 1 次搜索");
    expect(groups[1].events.map((event) => event.payload.path)).toEqual(["src/a.js", "src/b.js"]);
    expect(groups[1].summary).toBe("修改了 2 个文件 (+8 −1)");
    expect(groups[2].summary).toBe("测试通过 (full) · 40/40 · 276 ms");
  });

  test("F11 groups canonical runtime receipts once and exposes structured edit paths", async () => {
    const runtimeEvents = [
      { seq: 4, type: "verification.completed", payload: { receipt: { passed: true, testsPassed: 8, testsExecuted: 8, durationMs: 42, profileId: "frontend" } } },
      { seq: 5, type: "tool.completed", payload: { tool: "run_verification", passed: false, summary: "verification failed" } },
      { seq: 6, type: "tool.completed", payload: { tool: "edit_file", relativePath: "src/runtime.js", additions: 2 } },
    ];
    const groups = groupThreadActions(runtimeEvents);
    expect(groups.map((group) => group.type)).toEqual(["verify", "edit"]);
    expect(groups[0].events).toHaveLength(1);
    expect(groups[0].summary).toContain("测试通过 (frontend) · 8/8 · 42 ms");
    expect(groups[1].events[0].payload.relativePath).toBe("src/runtime.js");

    const run = createRun({ id: "runtime-actions", status: "verified", workspace: { workspacePath: "/tmp/runtime-actions" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    fetchRunEvents.mockResolvedValue({ events: runtimeEvents });
    render(<CodingRunWorkbench />);
    expect(await screen.findByText("测试通过 (frontend) · 8/8 · 42 ms")).toBeTruthy();
    fireEvent.click(screen.getByText("修改了 1 个文件 (+2 −0)"));
    const fileLink = screen.getByRole("button", { name: "src/runtime.js" });
    expect(fileLink.className).toContain("codex-file-link");
    fireEvent.click(fileLink);
    expect(screen.getByRole("complementary", { name: "代码变更审阅" })).toBeTruthy();
  });

  test("F10 decodes quoted UTF-8 diff paths and offers recovery for a missing section", () => {
    const patchText = [
      'diff --git "a/src/\\344\\270\\255\\346\\226\\207.js" "b/src/\\344\\270\\255\\346\\226\\207.js"',
      "--- a/src/中文.js", "+++ b/src/中文.js", "@@ -1 +1 @@", "-旧", "+新",
      "diff --git a/src/second.js b/src/second.js", "--- a/src/second.js", "+++ b/src/second.js", "@@ -1 +1 @@", "-a", "+b",
    ].join("\n");
    function View() {
      const [path, setPath] = React.useState("src/中文.js");
      return <UnifiedDiffView patchText={patchText} changedFiles={["src/中文.js", "src/second.js", "src/metadata-only.js"]} selectedPath={path} onSelectPath={setPath} />;
    }
    render(<View />);
    expect(screen.getByRole("region", { name: "文件差异：src/中文.js" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "下一个" }));
    expect(screen.getByRole("region", { name: "文件差异：src/second.js" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "上一个" }));
    expect(screen.getByRole("region", { name: "文件差异：src/中文.js" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "src/metadata-only.js" }));
    expect(screen.getByText("此文件暂无可显示的差异内容。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看全部文件" }));
    expect(screen.getByRole("region", { name: "文件差异：src/中文.js" })).toBeTruthy();
  });

  test("F9 appends follow-up and verification messages from live events in sequence order", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "live-followup", status: "verified", reviewGeneration: 1, pendingGate: { gate: "delivery" }, error: { message: "old" }, approvals: { delivery: { patchHash: "old" } }, workspace: { workspacePath: "/tmp/live-followup" } });
    const followed = updateRunFromEvent(run, { seq: 1, type: "run.followup", timestamp: "2026-01-01T00:00:01Z", payload: { instruction: "修正边界情况" } });
    expect(followed).toMatchObject({ status: "running", reviewGeneration: 2, pendingGate: null, error: null });
    expect(followed.approvals.delivery).toBeUndefined();
    expect(followed.followUps[0]).toMatchObject({ seq: 1, instruction: "修正边界情况" });
    const verified = updateRunFromEvent(followed, { seq: 2, type: "run.verified", timestamp: "2026-01-01T00:00:02Z", payload: { summary: "第二轮验证通过" } });
    expect(verified.messages.map((message) => message.seq)).toEqual([1, 2]);
    expect(verified.messages[1]).toMatchObject({ role: "assistant", text: "第二轮验证通过", seq: 2 });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: { ...run, lastSeq: 0 } });
    fetchRunEvents.mockResolvedValue({ events: [] });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(Source.sources.length).toBe(1));
    act(() => Source.sources[0].emit("run.followup", { seq: 1, type: "run.followup", timestamp: "2026-01-01T00:00:01Z", payload: { instruction: "修正边界情况" } }));
    expect(await screen.findByText("修正边界情况")).toBeTruthy();
    act(() => Source.sources[0].emit("run.verified", { seq: 2, type: "run.verified", timestamp: "2026-01-01T00:00:02Z", payload: { summary: "第二轮验证通过" } }));
    expect(await screen.findByText("第二轮验证通过")).toBeTruthy();
    expect(screen.getByText("修正边界情况").compareDocumentPosition(screen.getByText("第二轮验证通过")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("blocks commit when the delivery preview belongs to an older review generation", async () => {
    const run = createRun({ id: "stale-review", status: "verified", reviewGeneration: 3, approvals: { delivery: { patchHash: "same-patch", reviewGeneration: 3 } }, patchSummary: { patchHash: "same-patch" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: { currentPatchHash: "same-patch", reviewGeneration: 2, checklist: { ready: true }, canCommit: true } });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(deliveryPreview).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "提交到隔离分支" }).disabled).toBe(true);
    expect(deliveryCommit).not.toHaveBeenCalled();
  });

  test("opens the diff drawer from review controls and edited filenames, with file navigation", async () => {
    const patchText = [
      "diff --git a/src/a.js b/src/a.js", "--- a/src/a.js", "+++ b/src/a.js", "@@ -1 +1 @@", "-const a = 0;", "+const a = 1;",
      "diff --git a/src/b.js b/src/b.js", "--- a/src/b.js", "+++ b/src/b.js", "@@ -1 +1 @@", "-const b = 0;", "+const b = 1;",
    ].join("\n");
    const run = createRun({
      id: "drawer-run",
      status: "verified",
      patchSummary: { changedFiles: ["src/a.js", "src/b.js"], additions: 2, deletions: 2, patchHash: "drawer-hash" },
      workspace: { workspacePath: "/tmp/drawer-run" },
    });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    fetchRunEvents.mockResolvedValue({ events: [
      { seq: 1, type: "tool.completed", payload: { tool: "edit_file", path: "src/a.js" } },
      { seq: 2, type: "tool.completed", payload: { tool: "edit_file", path: "src/b.js" } },
    ] });
    deliveryPreview.mockResolvedValue({ delivery: { patchText, changedFiles: ["src/a.js", "src/b.js"], additions: 2, deletions: 2, currentPatchHash: "drawer-hash" } });

    render(<CodingRunWorkbench />);
    const drawer = await screen.findByRole("complementary", { name: "代码变更审阅" });
    expect((await within(drawer).findByRole("button", { name: "src/a.js" })).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "关闭代码变更抽屉" }));
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    expect(within(screen.getByRole("complementary", { name: "代码变更审阅" })).getByRole("button", { name: "src/a.js" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "下一个" }));
    const activeFilter = within(screen.getByRole("complementary", { name: "代码变更审阅" })).getByRole("button", { name: "src/b.js" });
    expect(activeFilter.getAttribute("aria-pressed")).toBe("true");

    const editSummary = await screen.findByText(/修改了 2 个文件/);
    fireEvent.click(editSummary);
    fireEvent.click(document.querySelector(".codex-action-files .codex-file-link"));
    expect(within(screen.getByRole("complementary", { name: "代码变更审阅" })).getByRole("button", { name: "src/a.js" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("submits an eligible follow-up in the same workspace and clears the previous delivery preview", async () => {
    const patchHash = "followup-patch";
    const run = createRun({
      id: "followup-run",
      status: "verified",
      approvals: { delivery: { patchHash } },
      patchSummary: { patchHash, changedFiles: ["src/current.js"], additions: 1, deletions: 0 },
      workspace: { workspacePath: "/tmp/followup-run" },
    });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    let followupAccepted = false;
    fetchTask.mockImplementation(() => Promise.resolve({ task: followupAccepted ? { ...run, status: "running" } : run }));
    deliveryPreview.mockResolvedValue({ delivery: { currentPatchHash: patchHash, patchText: "diff --git a/src/current.js b/src/current.js\n", changedFiles: ["src/current.js"], checklist: { ready: true }, canCommit: true } });
    submitRunFollowup.mockImplementation(() => {
      followupAccepted = true;
      return Promise.resolve({ run: { ...run, status: "running", delivery: { currentPatchHash: patchHash }, approvals: { delivery: { patchHash } } } });
    });

    render(<CodingRunWorkbench />);
    const followup = await screen.findByLabelText("Follow-up instruction");
    fireEvent.change(followup, { target: { value: "再补一个键盘操作测试" } });
    fireEvent.click(screen.getByRole("button", { name: "继续执行" }));

    await waitFor(() => expect(submitRunFollowup).toHaveBeenCalledWith("followup-run", "再补一个键盘操作测试"));
    expect(await screen.findByText("再补一个键盘操作测试")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "批准提交" })).toBeNull();
    expect(screen.queryByRole("button", { name: "提交到隔离分支" })).toBeNull();
    expect(deliveryPreview).toHaveBeenCalledTimes(1);
  });

  test("returns to the Focus Composer with + 新建任务 from an active run", async () => {
    fetchTasks.mockResolvedValue({ tasks: [createRun()] });
    fetchTask.mockResolvedValue({ task: createRun() });
    render(<CodingRunWorkbench />);

    expect(await screen.findByRole("region", { name: "任务工作区" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect(screen.getByRole("region", { name: "新建任务" })).toBeTruthy();
    expect(screen.getByLabelText("Autonomous requirement").value).toBe("");
  });

  test("rehydrates a persisted plan approval and approves the plan gate", async () => {
    const run = createRun();
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });

    render(<CodingRunWorkbench config={{ targetRepoPath: "/workspace/demo" }} />);

    expect(await screen.findByRole("status", { name: "计划待确认" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Update the delivery summary view." })).toBeTruthy();
    expect(screen.getByRole("button", { name: "批准并执行" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准并执行" }));

    await waitFor(() => {
      expect(approveRunGate).toHaveBeenCalledWith("run-001", { gate: "plan", decision: "approve" });
    });
  });

  test("submits an autonomous run and streams events into activity and run usage", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "run-live", status: "running", plan: null });
    submitAutonomousRun.mockResolvedValue({ run });
    fetchTask.mockResolvedValue({ task: run });

    render(<CodingRunWorkbench />);
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "Add a concise task summary" } });
    fireEvent.click(screen.getByRole("button", { name: "开始执行" }));

    await waitFor(() => {
      expect(submitAutonomousRun).toHaveBeenCalledWith({
        requirement: "Add a concise task summary",
        requirePlanApproval: true,
        requireDeliveryApproval: true,
      });
    });
    await waitFor(() => expect(Source.sources.length).toBeGreaterThan(0));
    const source = Source.sources[0];
    expect(source.url).toBe("/api/ai/tasks/run-live/events");
    act(() => {
      source.emit("tool.completed", {
        seq: 1,
        type: "tool.completed",
        timestamp: "2026-12-14T10:00:00.000Z",
        payload: { tool: "search_files", summary: "Found two matching components" },
      });
      source.emit("model.completed", {
        seq: 2,
        type: "model.completed",
        timestamp: "2026-12-14T10:00:01.000Z",
        payload: { usage: { totalTokens: 640, cachedTokens: 120, latencyMs: 800 } },
      });
    });

    const searchGroup = await screen.findByText(/次搜索/);
    fireEvent.click(searchGroup);
    expect(screen.getByText(/搜索代码 · Found two matching components/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "耗时与追踪" }));
    const usage = screen.getByRole("region", { name: "运行耗时与用量" });
    expect(within(usage).getByText("总 Token").parentElement.textContent).toContain("640");
    expect(within(usage).getByText("总耗时").parentElement.textContent).toContain("800 ms");
  });

  test("renders a unified diff, verification receipt, and terminal output", async () => {
    const patchText = [
      "diff --git a/src/delivery/Summary.jsx b/src/delivery/Summary.jsx",
      "index 1234567..89abcde 100644",
      "--- a/src/delivery/Summary.jsx",
      "+++ b/src/delivery/Summary.jsx",
      "@@ -1,1 +1,1 @@",
      "-const label = 'Old';",
      "+const label = 'Ready';",
    ].join("\n");
    const run = createRun({
      status: "verified",
      patchSummary: { changedFiles: ["src/delivery/Summary.jsx"], additions: 1, deletions: 1, patchHash: "patch-hash-1234567890" },
      latestVerificationReceipt: {
        profileId: "full",
        passed: true,
        testsPassed: 12,
        testsExecuted: 12,
        patchHash: "patch-hash-1234567890",
        durationMs: 1450,
        stdoutTail: "12 tests passed",
        stderrTail: "warning: one snapshot was updated",
      },
    });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: {
      patchText,
      changedFiles: ["src/delivery/Summary.jsx"],
      additions: 1,
      deletions: 1,
      currentPatchHash: "patch-hash-1234567890",
      checklist: { ready: true },
    } });

    render(<CodingRunWorkbench />);
    expect(await screen.findByText("-const label = 'Old';")).toBeTruthy();
    expect(screen.getByText("+const label = 'Ready';")).toBeTruthy();

    expect(screen.getByRole("heading", { name: "验证结果" })).toBeTruthy();
    expect(screen.getByText(/full ·/)).toBeTruthy();
    expect(screen.getByText("12 tests passed")).toBeTruthy();
    expect(screen.getByText("warning: one snapshot was updated")).toBeTruthy();
  });

  test("approves delivery, creates an isolated commit, and shows sandbox limits", async () => {
    const patchHash = "patch-hash-abcdef123456";
    const run = createRun({
      id: "run-delivery",
      status: "awaiting_delivery_approval",
      pendingGate: { gate: "delivery", patchHash },
      patchSummary: { changedFiles: ["src/delivery/Summary.jsx"], additions: 3, deletions: 1, patchHash },
      latestVerificationReceipt: { profileId: "full", passed: true, testsPassed: 12, testsExecuted: 12, patchHash },
    });
    const approvedRun = createRun({
      ...run,
      status: "verified",
      pendingGate: null,
      approvals: { delivery: { gate: "delivery", patchHash } },
    });
    const commitHash = "1234567890abcdef1234567890abcdef12345678";
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: {
      currentPatchHash: patchHash,
      patchText: "",
      changedFiles: ["src/delivery/Summary.jsx"],
      additions: 3,
      deletions: 1,
      checklist: { ready: true },
      canCommit: true,
      remoteDisabled: true,
    } });
    approveRunGate.mockResolvedValue({ run: approvedRun });
    deliveryCommit.mockResolvedValue({
      task: createRun({ ...approvedRun, status: "committed", delivery: { commitHash } }),
      delivery: { status: "committed", commitHash, remoteDisabled: true },
    });

    render(<CodingRunWorkbench />);
    await waitFor(() => expect(screen.getByRole("button", { name: "批准提交" }).disabled).toBe(false));
    fireEvent.click(await screen.findByRole("button", { name: "批准提交" }));

    await waitFor(() => {
      expect(approveRunGate).toHaveBeenCalledWith("run-delivery", {
        gate: "delivery",
        decision: "approve",
        expectedPatchHash: patchHash,
        reviewGeneration: 1,
      });
    });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "提交到隔离分支" })[0].disabled).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: "提交到隔离分支" })[0]);

    await waitFor(() => expect(deliveryCommit).toHaveBeenCalledWith("run-delivery", { expectedPatchHash: patchHash, reviewGeneration: 1 }));
    await waitFor(() => expect(screen.getByLabelText("Delivery actions").textContent).toContain(commitHash));
    expect(screen.getByLabelText("Delivery actions").textContent).toContain("远程推送和 PR 已禁用");
    expect(deliveryCommit).toHaveBeenCalledWith("run-delivery", { expectedPatchHash: patchHash, reviewGeneration: 1 });
  });

  test("cancels an active run from the run header", async () => {
    const run = createRun({ id: "run-active", status: "verifying", plan: null });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    const cancelledRun = createRun({ id: "run-active", status: "cancelled", plan: null });
    cancelRun.mockResolvedValue({ run: cancelledRun });

    render(<CodingRunWorkbench />);
    await screen.findByRole("region", { name: "任务工作区" });
    const progress = screen.getByRole("list", { name: "任务进度" });
    expect(progress.querySelectorAll(".codex-progress-step--current")).toHaveLength(1);
    expect(progress.querySelector(".codex-progress-step--current").textContent).toBe("验证");
    fireEvent.click(await screen.findByRole("button", { name: "停止运行" }));

    await waitFor(() => {
      expect(cancelRun).toHaveBeenCalledWith("run-active", "Cancelled from the delivery workbench");
    });
    await waitFor(() => expect(screen.getAllByText("已取消").length).toBeGreaterThan(0));
  });

  test("does not offer commit after cancellation even when delivery was approved", async () => {
    const run = createRun({ id: "cancelled-approved", status: "cancelled", approvals: { delivery: { patchHash: "hash-1" } }, patchSummary: { patchHash: "hash-1" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    render(<CodingRunWorkbench />);
    expect((await screen.findAllByText("已取消")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "提交到隔离分支" })).toBeNull();
    expect(screen.queryByRole("button", { name: "批准提交" })).toBeNull();
  });

  test("leaves target path blank and omits it from default autonomous submits", async () => {
    submitAutonomousRun.mockResolvedValue({ run: createRun({ id: "default-target", status: "running" }) });
    render(<CodingRunWorkbench config={{ repoPath: "/legacy/repository" }} />);
    expect(screen.queryByLabelText("目标仓库")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /运行设置/ }));
    expect(screen.getByLabelText("目标仓库").value).toBe("");
    expect(screen.getByLabelText("目标仓库").placeholder).toBe("默认：内置 Patchboard");
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "Use built in target" } });
    fireEvent.click(screen.getByRole("button", { name: "开始执行" }));
    await waitFor(() => expect(submitAutonomousRun).toHaveBeenCalledWith({ requirement: "Use built in target", requirePlanApproval: true, requireDeliveryApproval: true }));
  });

  test("uses the effective configured target in the autonomous composer placeholder", async () => {
    render(<CodingRunWorkbench config={{ targetRepoExplicit: true, targetRepoPath: "/workspace/conduit-realworld-example-app" }} defaultTargetLabel="conduit-realworld-example-app" />);
    fireEvent.click(screen.getByRole("button", { name: /运行设置/ }));
    expect(screen.getByLabelText("目标仓库").placeholder).toBe("默认：conduit-realworld-example-app");
  });

  test("treats an explicit external repository named Patchboard as an external target", async () => {
    render(<CodingRunWorkbench config={{ targetRepoExplicit: true, targetRepoPath: "/ext/Patchboard" }} defaultTargetLabel="Patchboard" />);
    fireEvent.click(screen.getByRole("button", { name: /运行设置/ }));
    expect(screen.getByLabelText("目标仓库").placeholder).toBe("默认：Patchboard");
  });

  test("autonomous target explicitness takes precedence over the legacy flag", () => {
    expect(getTargetLabel({ autonomousTargetExplicit: false, targetRepoExplicit: true, targetRepoPath: "/legacy/conduit-realworld-example-app" }, "autonomous")).toBe("Patchboard");
    expect(getTargetLabel({ autonomousTargetExplicit: true, targetRepoExplicit: false, targetRepoPath: "/workspace/demo" }, "autonomous")).toBe("demo");
  });

  test.each([
    ["TARGET_REPO_NOT_FOUND", "未找到目标代码仓库，请在运行设置中切换为「内置 Patchboard」或检查本地路径是否存在。", true],
    ["MODEL_RATE_LIMITED", "模型 API 触发限流或额度上限（429），请稍后重试或检查模型套餐用量。", false],
  ])("failed run %s shows a diagnostic and retries from the composer", async (code, diagnosis, opensSettings) => {
    render(<CodingRunWorkbench />);
    submitAutonomousRun.mockResolvedValueOnce({ run: createRun({
      id: `failed-${code}`, status: "failed", plan: null, requirement: "修复任务列表分页", error: { code, message: "upstream detail" },
    }) });
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "修复任务列表分页" } });
    fireEvent.click(screen.getByRole("button", { name: "开始执行" }));
    expect(await screen.findByRole("alert", { name: "运行失败诊断" })).toBeTruthy();
    expect(screen.getByText(diagnosis)).toBeTruthy();
    expect(screen.getByText("upstream detail")).toBeTruthy();
    expect(screen.queryByText("正在探索代码库并制定实施计划…")).toBeNull();
    expect(document.querySelector(".codex-progress-step--current")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "修改配置并重试" }));
    expect(screen.getByLabelText("Autonomous requirement").value).toBe("修复任务列表分页");
    if (opensSettings) {
      expect(screen.getByLabelText("运行设置")).toBeTruthy();
      expect(screen.getByLabelText("目标仓库")).toBeTruthy();
    }
  });

  test("built-in Patchboard target preset clears a custom target path", async () => {
    render(<CodingRunWorkbench config={{ availableTargets: [{ id: "demo", name: "Demo", path: "/workspace/demo" }] }} />);
    fireEvent.click(screen.getByRole("button", { name: /运行设置/ }));
    fireEvent.change(screen.getByLabelText("目标仓库"), { target: { value: "/tmp/custom-repo" } });
    fireEvent.click(screen.getByRole("button", { name: "内置 Patchboard" }));
    expect(screen.getByLabelText("目标仓库").value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Demo" }));
    expect(screen.getByLabelText("目标仓库").value).toBe("/workspace/demo");
  });

  test("renders plan scope assumptions and out of scope items", async () => {
    fetchTasks.mockResolvedValue({ tasks: [createRun({ id: "scoped-plan", plan: { summary: "范围清晰", assumptions: ["沿用现有 API"], outOfScope: ["不调整权限模型"] } })] });
    render(<CodingRunWorkbench />);
    expect(await screen.findByText("范围约定")).toBeTruthy();
    expect(screen.getByText("沿用现有 API")).toBeTruthy();
    expect(screen.getByText("暂不修改")).toBeTruthy();
    expect(screen.getByText("不调整权限模型")).toBeTruthy();
  });

  test.each(["pending", "failed"])("F5 forces Legacy execution mode when config is %s", async (configState) => {
    if (configState === "pending") fetchConfig.mockReturnValue(new Promise(() => {}));
    else fetchConfig.mockRejectedValue(new Error("config request failed"));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "启动 AI 编排链路" }));
    await waitFor(() => expect(submitTask).toHaveBeenCalledWith(expect.objectContaining({ taskMode: "software_delivery", executionMode: "legacy" })));
  });

  test("App task/eval navigation preserves the active run and loads evaluation APIs", async () => {
    fetchConfig.mockResolvedValue({ agentMode: "autonomous" });
    const run = createRun({ id: "nav-preserved", status: "running" });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Add a compact delivery summary" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    await waitFor(() => expect(fetchEvalTasks).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    expect(screen.getByRole("heading", { name: "Add a compact delivery summary" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "任务" }).getAttribute("aria-selected")).toBe("true");
  });

  test("F1 keeps approval mandatory and refreshes the preview before allowing commit", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const patchHash = "f1-current-patch";
    const run = createRun({ id: "f1-verified", status: "verified", requireDeliveryApproval: false, patchSummary: { patchHash } });
    const approvedRun = createRun({ ...run, approvals: { delivery: { patchHash } } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview
      .mockResolvedValueOnce({ delivery: { currentPatchHash: patchHash, checklist: { ready: false }, canCommit: false } })
      .mockResolvedValueOnce({ delivery: { currentPatchHash: patchHash, checklist: { ready: true }, canCommit: true } })
      .mockResolvedValue({ delivery: { currentPatchHash: "f1-next-patch", checklist: { ready: false }, canCommit: false } });
    approveRunGate.mockResolvedValue({ run: approvedRun });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(Source.sources).toHaveLength(1));
    fireEvent.click(await screen.findByRole("button", { name: "批准提交" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "提交到隔离分支" })[0].disabled).toBe(true));
    await waitFor(() => expect(deliveryPreview.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "提交到隔离分支" })[0].disabled).toBe(false));

    act(() => Source.sources[0].emit("patch.updated", { seq: 1, type: "patch.updated", payload: { patchHash: "f1-next-patch" } }));
    await waitFor(() => expect(deliveryPreview.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByRole("button", { name: "批准提交" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "提交到隔离分支" })[0].disabled).toBe(true);
  });

  test("F4 ignores repeated Ctrl or Meta Enter while a submit is pending", async () => {
    let resolveSubmit;
    submitAutonomousRun.mockImplementation(() => new Promise((resolve) => { resolveSubmit = resolve; }));
    render(<CodingRunWorkbench />);
    const input = screen.getByLabelText("Autonomous requirement");
    fireEvent.change(input, { target: { value: "Start one run" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(submitAutonomousRun).toHaveBeenCalledTimes(1);
    await act(async () => resolveSubmit({ run: createRun({ id: "one-run", status: "running" }) }));
  });

  test("F3 keeps the active SSE stream and preview when its selected history item is clicked", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "same-run", status: "verified", patchSummary: { patchHash: "same-hash" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: { currentPatchHash: "same-hash", patchText: "diff --git a/x b/x\n", checklist: { ready: false }, canCommit: false } });
    render(<CodingRunWorkbench />);
    const selected = await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    await waitFor(() => expect(Source.sources).toHaveLength(1));
    fireEvent.click(selected);
    expect(Source.sources[0].closed).toBe(false);
    expect(screen.getByRole("button", { name: "批准提交" })).toBeTruthy();
    act(() => Source.sources[0].emit("approval.requested", { seq: 1, type: "approval.requested", payload: { gate: "delivery", patchHash: "same-hash" } }));
    expect(screen.getByRole("status", { name: "提交待确认" })).toBeTruthy();
    expect(Source.sources[0].closed).toBe(false);
  });

  test("clicking the selected live task keeps pending approval and follow-up controls locked", async () => {
    const run = createRun({ id: "same-pending", status: "awaiting_plan_approval" });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ run });
    let resolveApproval;
    approveRunGate.mockImplementation(() => new Promise((resolve) => { resolveApproval = resolve; }));
    const approvalView = render(<CodingRunWorkbench />);
    const history = await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    fireEvent.click(screen.getByRole("button", { name: "批准并执行" }));
    expect(screen.getByRole("button", { name: "批准并执行" }).disabled).toBe(true);
    fireEvent.click(history);
    expect(screen.getByRole("button", { name: "批准并执行" }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "批准并执行" }));
    expect(approveRunGate).toHaveBeenCalledTimes(1);
    await act(async () => resolveApproval({ run: createRun({ ...run, status: "running" }) }));
    approvalView.unmount();

    const followRun = createRun({ id: "same-follow-up", status: "verified", workspace: { workspacePath: "/tmp/follow-up" } });
    fetchTasks.mockResolvedValue({ tasks: [followRun] });
    fetchTask.mockResolvedValue({ run: followRun });
    let resolveFollowup;
    submitRunFollowup.mockImplementation(() => new Promise((resolve) => { resolveFollowup = resolve; }));
    const followView = render(<CodingRunWorkbench />);
    const followHistory = await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    fireEvent.change(screen.getByLabelText("Follow-up instruction"), { target: { value: "Add a boundary case" } });
    fireEvent.click(screen.getByRole("button", { name: /继续执行/ }));
    expect(screen.getByRole("button", { name: /正在继续/ }).disabled).toBe(true);
    fireEvent.click(followHistory);
    expect(screen.getByRole("button", { name: /正在继续/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /正在继续/ }));
    expect(submitRunFollowup).toHaveBeenCalledTimes(1);
    await act(async () => resolveFollowup({ run: createRun({ ...followRun, status: "running" }) }));
    followView.unmount();
  });

  test("a create resolving after exit reconciliation selects unless a newer live selection superseded it", async () => {
    let resolveCreate;
    const created = createRun({ id: "late-created", status: "running", requirement: "Late created run" });
    submitAutonomousRun.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    fetchTasks.mockResolvedValue({ tasks: [] });
    render(<CodingRunWorkbench />);
    fireEvent.change(await screen.findByLabelText("Autonomous requirement"), { target: { value: "Late created run" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(2));
    await act(async () => resolveCreate({ run: created }));
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    const createdItem = await screen.findByRole("button", { name: /选择任务：Late created run/ });
    expect(createdItem.className).toContain("selected");

    let resolveSecond;
    const second = createRun({ id: "late-superseded", status: "running", requirement: "Superseded create" });
    submitAutonomousRun.mockReturnValue(new Promise((resolve) => { resolveSecond = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: /新建任务/ }));
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "Superseded create" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: /选择任务：Late created run/ }));
    await act(async () => resolveSecond({ run: second }));
    expect(screen.getByRole("button", { name: /选择任务：Late created run/ }).className).toContain("selected");
    expect((await screen.findByRole("button", { name: /选择任务：Superseded create/ })).className).not.toContain("selected");
  });

  test("exit falls back to the active task retained from the initial list during demo", async () => {
    let resolveInitial;
    const initial = createRun({ id: "deferred-active", status: "running", requirement: "Initial active task" });
    fetchTasks.mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve; })).mockResolvedValueOnce({ tasks: [] });
    fetchTask.mockResolvedValue({ run: initial });
    render(<CodingRunWorkbench />);
    clickDemoPreset("演示 1 · 精准修复");
    await act(async () => resolveInitial({ tasks: [initial] }));
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    const selected = await screen.findByRole("button", { name: /选择任务：Initial active task/ });
    await waitFor(() => expect(fetchTask).toHaveBeenCalledWith("deferred-active"));
    expect(selected.className).toContain("selected");
  });

  test("exit reconciliation does not issue a snapshot request after immediate demo re-entry", async () => {
    let resolveExitList;
    const initial = createRun({ id: "reentry-active", status: "running", requirement: "Re-entry active task" });
    fetchTasks.mockResolvedValueOnce({ tasks: [initial] }).mockReturnValueOnce(new Promise((resolve) => { resolveExitList = resolve; })).mockResolvedValue({ tasks: [] });
    render(<CodingRunWorkbench />);
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    clickDemoPreset("演示 1 · 精准修复");
    await act(async () => resolveExitList({ tasks: [initial] }));
    expect(fetchTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(3));
    expect(fetchTask).toHaveBeenCalledWith("reentry-active");
  });

  test("demo diff is a shell sibling and one Escape closes the modal opened from More", async () => {
    render(<CodingRunWorkbench />);
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    const drawer = screen.getByRole("complementary", { name: "代码变更审阅" });
    const shell = drawer.parentElement;
    expect(shell.className).toContain("demo-thread-shell--diff");
    expect(shell.querySelector(".demo-thread").contains(drawer)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getAllByRole("button", { name: "展示修改前后" }).at(-1));
    expect(screen.getByRole("button", { name: "更多" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("dialog", { name: /精准修复/ })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("closes the live stream on approval rejection", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "rejected-live", status: "awaiting_delivery_approval" });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(Source.sources.length).toBe(1));
    act(() => Source.sources[0].emit("approval.rejected", { seq: 1, type: "approval.rejected", payload: { gate: "delivery" } }));
    expect(Source.sources[0].closed).toBe(true);
    expect((await screen.findAllByText("已取消")).length).toBeGreaterThan(0);
  });

  test("applies history events newer than the snapshot watermark before opening SSE", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "watermark-run", status: "running", lastSeq: 3, patchSummary: { patchHash: "patch-9" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    fetchRunEvents.mockResolvedValue({ events: [
      { seq: 4, type: "run.verified", payload: { patchSummary: { patchHash: "new-patch" }, verificationReceipt: { passed: true } } },
      { seq: 5, type: "approval.requested", payload: { gate: "delivery", patchHash: "new-patch" } },
    ] });
    render(<CodingRunWorkbench />);
    expect(await screen.findByRole("status", { name: "提交待确认" })).toBeTruthy();
    await waitFor(() => expect(Source.sources.length).toBe(1));
    expect(Source.sources[0].url).toContain("afterSeq=5");
    expect(screen.getByRole("status", { name: "提交待确认" })).toBeTruthy();
  });

  test("does not open SSE when newer bootstrap history already finishes the run", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "history-terminal", status: "running", lastSeq: 8 });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    fetchRunEvents.mockResolvedValue({ events: [
      { seq: 9, type: "approval.requested", payload: { gate: "delivery", patchHash: "hash" } },
      { seq: 10, type: "run.cancelled", payload: { reason: "cancelled from history" } },
    ] });
    render(<CodingRunWorkbench />);
    expect((await screen.findAllByText("已取消")).length).toBeGreaterThan(0);
    expect(screen.getByText("等待确认提交")).toBeTruthy();
    expect(Source.sources).toHaveLength(0);
  });

  test("ignores a commit response after switching to another run", async () => {
    let resolveCommit;
    const first = createRun({ id: "run-old", status: "verified", approvals: { delivery: { patchHash: "hash-old" } }, patchSummary: { patchHash: "hash-old" } });
    const second = createRun({ id: "run-new", status: "failed", error: { message: "new run selected" } });
    fetchTasks.mockResolvedValue({ tasks: [first, second] });
    fetchTask.mockImplementation((id) => Promise.resolve({ task: id === "run-old" ? first : second }));
    deliveryPreview.mockResolvedValue({ delivery: { currentPatchHash: "hash-old", checklist: { ready: true }, canCommit: true } });
    deliveryCommit.mockImplementation(() => new Promise((resolve) => { resolveCommit = resolve; }));
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "提交到隔离分支" })[0].disabled).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: "提交到隔离分支" })[0]);
    const otherRunButton = screen.getByRole("button", { name: "选择任务：Add a compact delivery summary，失败" });
    fireEvent.click(otherRunButton);
    await waitFor(() => expect(otherRunButton.className).toContain("selected"));
    await act(async () => resolveCommit({ task: createRun({ id: "run-old", status: "committed", delivery: { commitHash: "stale-commit" } }), delivery: { commitHash: "stale-commit" } }));
    expect(otherRunButton.className).toContain("selected");
    expect(screen.queryByText(/stale-commit/)).toBeNull();
  });

  test("approves and commits a verified patch without a previous delivery approval", async () => {
    const patchHash = "verified-patch-123";
    const run = createRun({ id: "verified-unapproved", status: "verified", patchSummary: { patchHash } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: { currentPatchHash: patchHash, checklist: { ready: true }, canCommit: true } });
    approveRunGate.mockResolvedValue({ run: createRun({ ...run, approvals: { delivery: { patchHash } } }) });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(screen.getByRole("button", { name: "批准提交" }).disabled).toBe(false));
    fireEvent.click(await screen.findByRole("button", { name: "批准提交" }));
    await waitFor(() => expect(approveRunGate).toHaveBeenCalledWith("verified-unapproved", { gate: "delivery", decision: "approve", expectedPatchHash: patchHash, reviewGeneration: 1 }));
    fireEvent.click(await screen.findByRole("button", { name: "提交到隔离分支" }));
    await waitFor(() => expect(deliveryCommit).toHaveBeenCalledWith("verified-unapproved", { expectedPatchHash: patchHash, reviewGeneration: 1 }));
  });

  test("switches the diff to aligned split columns with parsed old and new line numbers", async () => {
    const patchText = [
      "diff --git a/src/summary.js b/src/summary.js",
      "--- a/src/summary.js",
      "+++ b/src/summary.js",
      "@@ -10,2 +20,2 @@",
      " const before = true;",
      "-const label = 'Old';",
      "+const label = 'New';",
    ].join("\n");
    const run = createRun({
      status: "verified",
      patchSummary: { changedFiles: ["src/summary.js"], additions: 1, deletions: 1 },
    });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    deliveryPreview.mockResolvedValue({ delivery: { patchText, changedFiles: ["src/summary.js"], additions: 1, deletions: 1 } });

    render(<CodingRunWorkbench />);
    expect(await screen.findByRole("region", { name: "代码差异" })).toBeTruthy();
    expect(await screen.findByText("-const label = 'Old';")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "双栏视图" }));

    const split = screen.getByRole("table", { name: "Split diff for src/summary.js" });
    expect(within(split).getByRole("columnheader", { name: "旧版本" })).toBeTruthy();
    expect(within(split).getByRole("columnheader", { name: "新版本" })).toBeTruthy();
    const oldText = within(split).getByText("const label = 'Old';");
    const newText = within(split).getByText("const label = 'New';");
    expect(oldText.closest("[role=row]").textContent).toContain("11");
    expect(newText.closest("[role=row]").textContent).toContain("21");
    expect(oldText.closest("[role=row]").textContent).toContain("const label = 'New';");
  });

  test("shows trace cache, phase, compaction, and execution span analytics", async () => {
    const run = createRun({
      usage: {
        cacheHitPct: 37.5,
        cachedTokens: 150,
        promptTokens: 400,
        compactedObservations: 2,
        compactionSavedChars: 860,
        totalTokens: 930,
        reasoningTokens: 120,
        latencyMs: 1750,
        byPhase: {
          explore: { turns: 2, totalTokens: 320, latencyMs: 700 },
          coding: { turns: 1, totalTokens: 610, latencyMs: 1050 },
        },
      },
      repairRounds: 1,
      spans: [{ kind: "model", phase: "explore", latencyMs: 700, totalTokens: 320, seq: 1, timestamp: "2026-12-14T10:00:00.000Z" }],
      timeline: [{ kind: "tool", tool: "search_code", summary: "Searched issue service", phase: "explore", durationMs: 120, seq: 2, startedAt: "2026-12-14T10:00:01.000Z" }],
    });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });

    render(<CodingRunWorkbench />);
    fireEvent.click(await screen.findByRole("button", { name: "耗时与追踪" }));

    expect(screen.getByRole("heading", { name: "运行用量" })).toBeTruthy();
    expect(screen.getByText("37.5%")).toBeTruthy();
    expect(screen.getAllByText("探索").length).toBeGreaterThan(0);
    expect(screen.getByText("探索 / 编码")).toBeTruthy();
    expect(screen.getByText((_, node) => node.classList?.contains("trace-compaction-note"))).toBeTruthy();
    expect(screen.getByRole("heading", { name: "调用耗时瀑布图" })).toBeTruthy();
    expect(screen.getByText("模型")).toBeTruthy();
    expect(screen.getByText("Searched issue service")).toBeTruthy();
    expect(screen.getAllByText("930").length).toBeGreaterThan(0);
  });

  test("loads eval APIs and renders ablation arms with the eight-task matrix and exact mode labels", async () => {
    const taskIds = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"];
    fetchEvalTasks.mockResolvedValue({ tasks: taskIds.map((id, index) => ({
      id,
      title: `Benchmark task ${index + 1}`,
      difficulty: index < 2 ? "Easy" : "Medium",
      category: "patchboard",
    })) });
    const metrics = {
      taskCount: 8,
      passAt1: { ratio: 0.5, numerator: 4, denominator: 8 },
      passPowK: { ratio: 0.25, numerator: 2, denominator: 8 },
      firstPatchPassRate: 0.25,
      repairTriggeredCount: 4,
      medianLatencyMs: 1200,
      p95LatencyMs: 2100,
      tokensPerSuccess: 850,
      avgToolCalls: 3,
    };
    const liveReport = {
      runner: "ablationRunner",
      outFile: "/repo/.ai-runs/eval-ablation-live.json",
      mode: "live",
      model: "model-live",
      finishedAt: "2026-12-14T10:15:00.000Z",
      comparison: ["single-shot", "search-edit", "full-repair"].map((arm) => ({ arm, metrics: { ...metrics, arm } })),
      byArm: { "full-repair": { results: [{
        id: "T01",
        taskId: "T01",
        passed: true,
        verified: true,
        accepted: true,
        publicRegression: { passed: true },
        hiddenAcceptance: { passed: true },
        usage: { turns: 3, toolCalls: 4, totalTokens: 1700 },
        durationMs: 950,
      }] } },
    };
    const scriptedReport = {
      runner: "codingEvalRunner",
      fileName: "eval-suite-scripted.json",
      mode: "scripted",
      model: "scripted-mock",
      finishedAt: "2026-12-13T10:15:00.000Z",
      metrics: { ...metrics, repairSuccessCount: 2, cachedTokens: 300, totalTokens: 6800 },
      results: [],
    };
    fetchEvalReports.mockResolvedValue({ reports: [liveReport, scriptedReport], latest: liveReport });

    render(<CodingRunWorkbench />);
    fireEvent.click(await screen.findByRole("tab", { name: "评测" }));

    expect(await screen.findByRole("heading", { name: "三组方案对比" })).toBeTruthy();
    expect(fetchEvalTasks).toHaveBeenCalled();
    expect(fetchEvalReports).toHaveBeenCalled();
    expect(screen.getByRole("option", { name: "eval-ablation-live.json" })).toBeTruthy();
    expect(screen.getByText(/eval-ablation-live\.json · .*live.*model-live/)).toBeTruthy();
    expect(screen.getAllByText("single-shot").length).toBeGreaterThan(1);
    expect(screen.getAllByText("search-edit").length).toBeGreaterThan(1);
    expect(screen.getAllByText("full-repair").length).toBeGreaterThan(1);
    const matrix = screen.getAllByRole("region", { name: "基准任务结果" }).find((region) => region.querySelector("table"));
    taskIds.forEach((id) => expect(within(matrix).getByText(id)).toBeTruthy());
    expect(within(matrix).getAllByText("PASS")).toHaveLength(3);

    fireEvent.change(screen.getByRole("combobox", { name: "评测报告" }), { target: { value: "eval-suite-scripted.json" } });
    expect((await screen.findAllByText("scripted-mock")).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "评测汇总" })).toBeTruthy();
  });

  test("F11 keeps source lines beginning with double plus and minus in split diffs and counts", () => {
    const patch = [
      "diff --git a/src/counter.js b/src/counter.js",
      "--- a/src/counter.js",
      "+++ b/src/counter.js",
      "@@ -10,2 +10,2 @@",
      "-old value;",
      "+new value;",
      "---legacy;",
      "+++counter;",
    ].join("\n");
    const { container } = render(<UnifiedDiffView patchText={patch} changedFiles={["src/counter.js"]} />);
    fireEvent.click(screen.getByRole("tab", { name: "双栏视图" }));

    const fileFilter = screen.getByRole("button", { name: /src\/counter\.js/ });
    expect(within(fileFilter).getByText("+2")).toBeTruthy();
    expect(within(fileFilter).getByText("−2")).toBeTruthy();
    expect(screen.getByText("--legacy;")).toBeTruthy();
    expect(screen.getByText("++counter;")).toBeTruthy();
    const rows = [...container.querySelectorAll(".diff-split-row")];
    const sourceLineRow = rows.find((row) => row.textContent.includes("--legacy;") && row.textContent.includes("++counter;"));
    expect(sourceLineRow).toBeTruthy();
    expect(within(sourceLineRow).getAllByText("11")).toHaveLength(2);
  });

  test("F11 classifies hunk-aware prefixes and keeps no-newline metadata after changes in both views", () => {
    const patch = ["diff --git a/src/example.js b/src/example.js", "--- a/src/example.js", "+++ b/src/example.js", "@@ -1 +1 @@", "--- bar", "+++ foo", "\\ No newline at end of file"].join("\n");
    const { container } = render(<UnifiedDiffView patchText={patch} changedFiles={["src/example.js"]} />);
    expect(container.querySelector(".diff-line--deletion .diff-line-content")?.textContent).toBe("--- bar");
    expect(container.querySelector(".diff-line--addition .diff-line-content")?.textContent).toBe("+++ foo");
    expect([...container.querySelectorAll(".diff-line--meta .diff-line-content")].some((node) => node.textContent === "\\ No newline at end of file")).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "双栏视图" }));
    const rows = [...container.querySelectorAll(".diff-split-table [role='row']")];
    const changeIndex = rows.findIndex((row) => row.classList.contains("diff-split-row") && row.textContent.includes("bar") && row.textContent.includes("foo"));
    const markerIndex = rows.findIndex((row) => row.textContent.includes("No newline at end of file"));
    expect(changeIndex).toBeGreaterThan(-1);
    expect(markerIndex).toBeGreaterThan(changeIndex);
  });

  test("empty diff shows only its empty state without view toggles or totals", () => {
    render(<UnifiedDiffView changedFiles={["src/empty.js"]} />);
    expect(screen.getByText("暂无代码变更")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "统一视图" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "双栏视图" })).toBeNull();
    expect(screen.queryByLabelText("0 additions and 0 deletions")).toBeNull();
  });

  test("F8 derives diff toolbar totals from parsed hunks including triple-sign source lines", () => {
    const patch = ["diff --git a/src/example.js b/src/example.js", "--- a/src/example.js", "+++ b/src/example.js", "@@ -1 +1 @@", "---bar", "+++foo"].join("\n");
    render(<UnifiedDiffView patchText={patch} changedFiles={["src/example.js"]} additions={99} deletions={88} />);
    expect(screen.getByLabelText("1 additions and 1 deletions")).toBeTruthy();
    expect(screen.getByLabelText("1 additions and 1 deletions").textContent).toContain("+1");
    expect(screen.getByLabelText("1 additions and 1 deletions").textContent).toContain("−1");
  });

  test("F12 orders same-millisecond tool and model spans by durable sequence", () => {
    const timestamp = "2026-12-14T10:00:00.123Z";
    const { container } = render(<TraceWaterfallPanel run={{
      spans: [{ kind: "model", label: "Later model turn", seq: 4, timestamp, latencyMs: 5 }],
      timeline: [{ kind: "tool", summary: "Earlier tool call", seq: 3, startedAt: timestamp, durationMs: 2 }],
    }} />);

    const labels = [...container.querySelectorAll(".trace-span-row .trace-span-description strong")].map((node) => node.textContent);
    expect(labels).toEqual(["Earlier tool call", "Later model turn"]);
  });

  test("F13 aggregates every trial and supports ablation reports without full-repair", async () => {
    fetchEvalTasks.mockResolvedValue({ tasks: [{ id: "T01", title: "Trial aggregation" }] });
    fetchEvalReports.mockResolvedValue({ reports: [{
      runner: "ablationRunner",
      fileName: "eval-search-only.json",
      arms: ["search-edit"],
      byArm: { "search-edit": { results: [
        { taskId: "T01", passed: true, publicRegression: { passed: true }, hiddenAcceptance: { passed: true } },
        { taskId: "T01", passed: false, publicRegression: { passed: false }, hiddenAcceptance: { passed: false } },
      ] } },
    }] });
    render(<EvalDashboardPanel />);

    const matrix = await screen.findByRole("region", { name: "基准任务结果" });
    expect(screen.getByRole("combobox", { name: "方案" }).value).toBe("search-edit");
    expect(within(matrix).getByText("FAIL (1/2)")).toBeTruthy();
    expect(within(matrix).queryByText("PASS")).toBeNull();
    expect(within(matrix).queryByText("Not run")).toBeNull();
  });

  test("F13 switches the task matrix between available ablation arms", async () => {
    fetchEvalTasks.mockResolvedValue({ tasks: [{ id: "T02", title: "Arm selector" }] });
    fetchEvalReports.mockResolvedValue({ reports: [{
      runner: "ablationRunner",
      fileName: "eval-arms.json",
      comparison: [{ arm: "full-repair" }, { arm: "search-edit" }],
      byArm: {
        "full-repair": { results: [{ taskId: "T02", passed: false }] },
        "search-edit": { results: [{ taskId: "T02", passed: true }] },
      },
    }] });
    render(<EvalDashboardPanel />);

    const matrix = await screen.findByRole("region", { name: "基准任务结果" });
    const armSelector = screen.getByRole("combobox", { name: "方案" });
    expect(armSelector.value).toBe("full-repair");
    expect(within(matrix).getByText("FAIL")).toBeTruthy();
    fireEvent.change(armSelector, { target: { value: "search-edit" } });
    expect(within(matrix).getByText("PASS")).toBeTruthy();
    expect(within(matrix).queryByText("FAIL")).toBeNull();
  });

  test("F13 displays projected check outcomes and sums projected multi-trial usage", async () => {
    fetchEvalTasks.mockResolvedValue({ tasks: [{ id: "T01", title: "Projected results" }] });
    fetchEvalReports.mockResolvedValue({ reports: [{ runner: "ablationRunner", fileName: "eval-projected.json", arms: ["search-edit"], byArm: { "search-edit": { results: [
      { taskId: "T01", passed: true, publicPassed: true, hiddenPassed: true, accepted: true, turns: 2, toolCalls: 3, tokens: 100, durationMs: 120 },
      { taskId: "T01", passed: true, publicPassed: true, hiddenPassed: true, accepted: true, turns: 4, toolCalls: 5, tokens: 250, durationMs: 180 },
    ] } } }] });
    render(<EvalDashboardPanel />);
    const matrix = await screen.findByRole("region", { name: "基准任务结果" });
    expect(within(matrix).getAllByText("PASS")).toHaveLength(3);
    expect(within(matrix).getByText("350")).toBeTruthy();
    expect(within(matrix).getByText("300 ms")).toBeTruthy();
    expect(within(matrix).getByText("6 / 8")).toBeTruthy();
  });

  test("F14 preserves a report selected during refresh and falls back when it disappears", async () => {
    fetchEvalTasks.mockResolvedValue({ tasks: [{ id: "T01" }] });
    let resolveRefresh;
    const pending = new Promise((resolve) => { resolveRefresh = resolve; });
    fetchEvalReports
      .mockResolvedValueOnce({ reports: [
        { fileName: "latest-a.json", results: [] },
        { fileName: "chosen-b.json", results: [] },
      ] })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ reports: [
        { fileName: "latest-c.json", results: [] },
        { fileName: "other-d.json", results: [] },
      ] });
    render(<EvalDashboardPanel />);

    const selector = await screen.findByRole("combobox", { name: "评测报告" });
    fireEvent.change(selector, { target: { value: "chosen-b.json" } });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(fetchEvalReports).toHaveBeenCalledTimes(2));
    fireEvent.change(selector, { target: { value: "latest-a.json" } });
    fireEvent.change(selector, { target: { value: "chosen-b.json" } });
    await act(async () => { resolveRefresh({ reports: [
      { fileName: "latest-a.json", results: [] },
      { fileName: "chosen-b.json", results: [] },
    ] }); });
    await waitFor(() => expect(selector.value).toBe("chosen-b.json"));

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(fetchEvalReports).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(selector.value).toBe("latest-c.json"));
  });

  test("voice input streams interim text and appends finalized speech in the opening composer", async () => {
    class SpeechRecognitionMock {
      static instances = [];
      constructor() { SpeechRecognitionMock.instances.push(this); }
      start() { this.started = true; }
      stop() { this.stopped = true; this.onend?.(); }
    }
    vi.stubGlobal("SpeechRecognition", SpeechRecognitionMock);
    render(<CodingRunWorkbench />);
    const input = screen.getByLabelText("Autonomous requirement");
    fireEvent.change(input, { target: { value: "已有内容" } });
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const recognition = SpeechRecognitionMock.instances[0];
    expect(recognition.started).toBe(true);
    expect(screen.getByRole("button", { name: "停止语音输入" }).getAttribute("aria-pressed")).toBe("true");
    act(() => recognition.onresult({ resultIndex: 0, results: [{ 0: { transcript: "实时文字" }, isFinal: false }] }));
    expect(screen.getByText("正在聆听 · 实时文字")).toBeTruthy();
    act(() => recognition.onresult({ resultIndex: 0, results: [{ 0: { transcript: "补充说明" }, isFinal: true }] }));
    expect(input.value).toBe("已有内容 补充说明");
    fireEvent.click(screen.getByRole("button", { name: "停止语音输入" }));
    expect(recognition.stopped).toBe(true);
    expect(screen.getByRole("button", { name: "语音输入" }).getAttribute("aria-pressed")).toBe("false");
  });

  test("voice input explains when speech recognition is unavailable", () => {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    render(<CodingRunWorkbench />);
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    expect(screen.getByRole("status").textContent).toContain("当前浏览器暂不支持语音输入，建议使用 Chrome 或 Edge");
  });

  test("voice input appends finalized speech to the thread follow-up composer", async () => {
    class SpeechRecognitionMock {
      static instances = [];
      constructor() { SpeechRecognitionMock.instances.push(this); }
      start() {}
      stop() { this.onend?.(); }
    }
    vi.stubGlobal("SpeechRecognition", SpeechRecognitionMock);
    const run = createRun({ id: "voice-followup", status: "verified", workspace: { workspacePath: "/tmp/voice-followup" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    render(<CodingRunWorkbench />);
    const input = await screen.findByLabelText("Follow-up instruction");
    fireEvent.change(input, { target: { value: "保留现有行为" } });
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const recognition = SpeechRecognitionMock.instances[0];
    act(() => recognition.onresult({ resultIndex: 0, results: [{ 0: { transcript: "增加边界测试" }, isFinal: true }] }));
    expect(input.value).toBe("保留现有行为 增加边界测试");
  });

  test("preset demos stay offline while switching scenarios, opening comparisons, and tracing", async () => {
    const sourceInstances = [];
    class Source { constructor() { sourceInstances.push(this); } addEventListener() {} close() {} }
    vi.stubGlobal("EventSource", Source);
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(1));
    const networkCalls = () => [fetchTask, fetchRunEvents, deliveryPreview, fetchArtifactContent, submitAutonomousRun, submitRunFollowup, approveRunGate, cancelRun, deliveryCommit].reduce((total, fn) => total + fn.mock.calls.length, 0);
    const baseline = networkCalls();
    for (const [title, scenario] of [["演示 1 · 精准修复", "demo-bugfix"], ["演示 2 · 跨栈自修复", "demo-cross-stack"], ["演示 3 · 模糊收敛+追问", "demo-vague-followup"]]) {
      clickDemoPreset(title);
      expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
      expect(screen.getByRole("heading", { name: title })).toBeTruthy();
      expect(screen.getByText("patchboard · demo-preset")).toBeTruthy();
      expect(scenario).toContain("demo-");
    }
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "重播" }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "跳至完成" }));
    fireEvent.click(screen.getByRole("button", { name: "耗时与追踪" }));
    fireEvent.click(screen.getAllByRole("button", { name: "展示修改前后" })[0]);
    const archiveToggle = screen.queryByRole("checkbox", { name: /包含已归档/ });
    if (archiveToggle) {
      fireEvent.click(archiveToggle);
      expect(screen.getByText("当前统计范围：包含活跃与已归档")).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("tab", { name: "代码与测试对比" }));
    const openDiff = screen.getByRole("button", { name: "打开完整代码 Diff" });
    if (!openDiff.disabled) fireEvent.click(openDiff);
    expect(networkCalls()).toBe(baseline);
    expect(sourceInstances).toHaveLength(0);
  });

  test("a late initial task list cannot replace an active demo or bootstrap a live stream", async () => {
    let resolveTasks;
    fetchTasks.mockReturnValue(new Promise((resolve) => { resolveTasks = resolve; }));
    const sourceInstances = [];
    class Source { constructor() { sourceInstances.push(this); } addEventListener() {} close() {} }
    vi.stubGlobal("EventSource", Source);
    render(<CodingRunWorkbench />);
    clickDemoPreset("演示 1 · 精准修复");
    await act(async () => resolveTasks({ tasks: [createRun({ id: "late-live", status: "running" })] }));
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    expect(fetchTask).not.toHaveBeenCalled();
    expect(fetchRunEvents).not.toHaveBeenCalled();
    expect(deliveryPreview).not.toHaveBeenCalled();
    expect(sourceInstances).toHaveLength(0);
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    await waitFor(() => expect(screen.queryByText("预设演示 · 离线回放")).toBeNull());
    expect(await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ })).toBeTruthy();
    expect(fetchTask).toHaveBeenCalledWith("late-live");
  });

  test("scripted demo gates advance locally without live mutation calls", async () => {
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(1));
    const apiFns = [fetchTask, fetchRunEvents, deliveryPreview, fetchArtifactContent, submitAutonomousRun, submitRunFollowup, approveRunGate, cancelRun, deliveryCommit];
    const before = apiFns.map((fn) => fn.mock.calls.length);
    let cursor = 0;
    const enter = (label) => clickDemoPreset(label);
    const walkToGate = (scenarioId, gate) => {
      const stepIndex = DEMO_SCENARIOS.find((scenario) => scenario.id === scenarioId).steps.findIndex((step) => step.requiresGate === gate);
      if (stepIndex < cursor) cursor = 0;
      while (cursor < stepIndex) { fireEvent.click(screen.getByRole("button", { name: "下一步" })); cursor += 1; }
      fireEvent.click(screen.getByRole("button", { name: "继续" }));
    };
    enter("演示 1 · 精准修复");
    walkToGate("demo-bugfix", "plan");
    fireEvent.click(screen.getByRole("button", { name: "批准并执行（演示）" }));
    cursor += 1;
    walkToGate("demo-bugfix", "delivery");
    fireEvent.click(screen.getByRole("button", { name: "批准提交（演示）" }));
    cursor = 0;
    enter("演示 3 · 模糊收敛+追问");
    walkToGate("demo-vague-followup", "followup");
    fireEvent.click(screen.getByRole("button", { name: "发送追问（演示）" }));
    expect(apiFns.map((fn) => fn.mock.calls.length)).toEqual(before);
  });

  test("new task and eval navigation exit demo mode", async () => {
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(1));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect(screen.queryByText("预设演示 · 离线回放")).toBeNull();
    clickDemoPreset("演示 2 · 跨栈自修复");
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    await waitFor(() => expect(screen.queryByText("预设演示 · 离线回放")).toBeNull());
  });

  test("selecting the already active historical run exits demo before the same-id shortcut", async () => {
    const run = createRun({ id: "selected-live-run", status: "running" });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    const sourceInstances = [];
    class Source { constructor() { sourceInstances.push(this); } addEventListener() {} close() {} }
    vi.stubGlobal("EventSource", Source);
    render(<CodingRunWorkbench />);
    const historyButton = await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    await waitFor(() => expect(sourceInstances.length).toBeGreaterThan(0));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(historyButton);
    expect(screen.queryByText("预设演示 · 离线回放")).toBeNull();
    await waitFor(() => expect(sourceInstances.length).toBeGreaterThan(1));
  });

  test("manually stepped demo plan gate is visible and the more menu closes on actions and Escape", async () => {
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(fetchTasks).toHaveBeenCalledTimes(1));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(screen.getByRole("button", { name: "批准并执行（演示）" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准并执行（演示）" }));
    expect(screen.getByText(/步骤 3 \/ 7/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "跳至完成" }));
    expect(screen.queryByRole("button", { name: "跳至完成" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "跳至完成" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("button", { name: "跳至完成" })).toBeNull();
  });

  test("a create resolving during demo is kept in live history and reconciled on exit", async () => {
    let resolveCreate;
    const created = createRun({ id: "created-during-demo", status: "running", requirement: "Run created before demo" });
    submitAutonomousRun.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(composer, { target: { value: "Run created before demo" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    clickDemoPreset("演示 1 · 精准修复");
    await act(async () => resolveCreate({ run: created }));
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    fetchTasks.mockResolvedValue({ tasks: [created] });
    fetchTask.mockResolvedValue({ run: created });
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    fireEvent.click(screen.getByRole("tab", { name: "任务" }));
    expect(await screen.findByRole("button", { name: /选择任务：Run created before demo/ })).toBeTruthy();
    await waitFor(() => expect(fetchTask).toHaveBeenCalledWith("created-during-demo"));
  });

  test("approval and follow-up controls recover across demo and stale completions cannot clear newer work", async () => {
    const run = createRun({ id: "pending-controls", status: "awaiting_plan_approval", workspace: { workspacePath: "/tmp/run" } });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ run });
    let rejectApproval, resolveApproval;
    approveRunGate.mockImplementationOnce(() => new Promise((_, reject) => { rejectApproval = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveApproval = resolve; }));
    const rendered = render(<CodingRunWorkbench />);
    await screen.findByRole("button", { name: /批准并执行/ });
    fireEvent.click(screen.getByRole("button", { name: "批准并执行" }));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: /选择任务：Add a compact delivery summary/ }));
    const approve = screen.getByRole("button", { name: "批准并执行" });
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await act(async () => rejectApproval(new Error("stale approval")));
    expect(screen.getByRole("button", { name: "批准并执行" }).disabled).toBe(true);
    await act(async () => resolveApproval({ run: createRun({ id: run.id, status: "running" }) }));
    rendered.unmount();

    const followRun = createRun({ id: "follow-control", status: "verified", workspace: { workspacePath: "/tmp/run" } });
    fetchTasks.mockResolvedValue({ tasks: [followRun] });
    fetchTask.mockResolvedValue({ run: followRun });
    let rejectFollowup, resolveFollowup;
    submitRunFollowup.mockImplementationOnce(() => new Promise((_, reject) => { rejectFollowup = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFollowup = resolve; }));
    render(<CodingRunWorkbench />);
    const followup = await screen.findByLabelText("Follow-up instruction");
    fireEvent.change(followup, { target: { value: "Add one edge case" } });
    fireEvent.click(screen.getByRole("button", { name: /继续执行/ }));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: /选择任务：Add a compact delivery summary/ }));
    const continueButton = screen.getByRole("button", { name: /继续执行/ });
    expect(continueButton.disabled).toBe(false);
    fireEvent.click(continueButton);
    await act(async () => rejectFollowup(new Error("stale follow-up")));
    expect(screen.getByRole("button", { name: /正在继续/ }).disabled).toBe(true);
    await act(async () => resolveFollowup({ run: createRun({ id: followRun.id, status: "running" }) }));
    expect(screen.queryByRole("button", { name: /正在继续/ })).toBeNull();
    expect(screen.getByRole("button", { name: /继续执行/ }).disabled).toBe(true);
  });

  test("live diff grid class is suspended in demo and restored on exit", async () => {
    fetchTasks.mockResolvedValue({ tasks: [createRun({ id: "diff-run", status: "running" })] });
    fetchTask.mockResolvedValue({ task: createRun({ id: "diff-run", status: "running" }) });
    render(<CodingRunWorkbench />);
    await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    const grid = document.querySelector(".coding-workbench-grid");
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    expect(grid.classList.contains("coding-workbench-grid--with-diff")).toBe(true);
    clickDemoPreset("演示 1 · 精准修复");
    expect(grid.classList.contains("coding-workbench-grid--with-diff")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /选择任务：Add a compact delivery summary/ }));
    expect(grid.classList.contains("coding-workbench-grid--with-diff")).toBe(true);
    expect(screen.getByRole("button", { name: "收起变更" })).toBeTruthy();
  });

  test("a rejected in-flight poll and stale SSE error cannot issue live reads in demo", async () => {
    const sources = [];
    class Source { constructor() { sources.push(this); } addEventListener() {} close() { this.closed = true; } }
    vi.stubGlobal("EventSource", Source);
    fetchTasks.mockResolvedValue({ tasks: [createRun({ id: "poll-run", status: "running" })] });
    fetchTask.mockResolvedValue({ task: createRun({ id: "poll-run", status: "running" }) });
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(sources).toHaveLength(1));
    let rejectPoll;
    fetchRunEvents.mockReturnValueOnce(new Promise((_, reject) => { rejectPoll = reject; }));
    const taskCalls = fetchTask.mock.calls.length;
    const eventCalls = fetchRunEvents.mock.calls.length;
    act(() => sources[0].onerror());
    expect(fetchRunEvents).toHaveBeenCalledTimes(eventCalls + 1);
    clickDemoPreset("演示 1 · 精准修复");
    act(() => rejectPoll(new Error("offline")));
    act(() => sources[0].onerror?.());
    await act(async () => Promise.resolve());
    expect(fetchTask).toHaveBeenCalledTimes(taskCalls);
    expect(fetchRunEvents).toHaveBeenCalledTimes(eventCalls + 1);
    expect(sources[0].closed).toBe(true);
  });

  test("late create and exit reconciliation select the created run while preserving a newer same-trimmed draft", async () => {
    let resolveCreate;
    submitAutonomousRun.mockReturnValueOnce(new Promise((resolve) => { resolveCreate = resolve; }));
    fetchTasks.mockResolvedValue({ tasks: [] });
    const first = render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(composer, { target: { value: "Fix search case" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    clickDemoPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
    const returnedComposer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(returnedComposer, { target: { value: "  Fix search case  " } });
    const created1 = createRun({ id: "late-create-live", requirement: "Fix search case", status: "running" });
    fetchTask.mockResolvedValue({ task: created1 });
    await act(async () => resolveCreate({ run: created1 }));
    expect(await screen.findByRole("heading", { name: "Fix search case" })).toBeTruthy();
    first.unmount();

    let resolveCreate2;
    submitAutonomousRun.mockReturnValueOnce(new Promise((resolve) => { resolveCreate2 = resolve; }));
    fetchTasks.mockResolvedValueOnce({ tasks: [] });
    render(<CodingRunWorkbench />);
    const composer2 = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(composer2, { target: { value: "Deferred spacing draft" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "  Deferred spacing draft  " } });
    clickDemoPreset("演示 1 · 精准修复");
    const created2 = createRun({ id: "deferred-same-trim", requirement: "Deferred spacing draft", status: "running" });
    await act(async () => resolveCreate2({ run: created2 }));
    fetchTasks.mockResolvedValueOnce({ tasks: [created2] });
    fetchTask.mockResolvedValue({ task: created2 });
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
    expect(await screen.findByRole("heading", { name: "Deferred spacing draft" })).toBeTruthy();
  });

  test("a rejected exit list refresh still selects the retained initial active task", async () => {
    let resolveInitial;
    fetchTasks.mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve; }))
      .mockRejectedValueOnce(new Error("exit refresh failed"));
    const running = createRun({ id: "retained-initial-active", requirement: "Retained active run", status: "running" });
    fetchTask.mockResolvedValue({ task: running });
    render(<CodingRunWorkbench />);
    clickDemoPreset("演示 1 · 精准修复");
    await act(async () => resolveInitial({ tasks: [running] }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
    await waitFor(() => expect(fetchTask).toHaveBeenCalledWith("retained-initial-active"));
    expect(await screen.findByRole("heading", { name: "Retained active run" })).toBeTruthy();
  });

  test("entering demo after the patch-artifact fallback is queued prevents the fallback request", async () => {
    const verified = createRun({ id: "artifact-guard-run", status: "verified", patchSummary: { patchHash: "sha256:guard" } });
    fetchTasks.mockResolvedValue({ tasks: [verified] });
    fetchTask.mockResolvedValue({ task: verified });
    let resolvePreview;
    deliveryPreview.mockReturnValueOnce(new Promise((resolve) => { resolvePreview = resolve; }));
    render(<CodingRunWorkbench />);
    await waitFor(() => expect(deliveryPreview).toHaveBeenCalledWith("artifact-guard-run"));
    const artifactCallsBefore = fetchArtifactContent.mock.calls.length;
    await act(async () => {
      resolvePreview({ preview: { status: "ready", patchText: "" } });
      await Promise.resolve();
      clickDemoPreset("演示 1 · 精准修复");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchArtifactContent).toHaveBeenCalledTimes(artifactCallsBefore);
  });

  test("arming a preset preserves the live draft and starter through playback unless explicitly converted", async () => {
    render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    const starter = screen.getByRole("button", { name: "搜索忽略大小写" });
    fireEvent.click(starter);
    const liveDraft = composer.value;
    armComposerPreset("演示 2 · 跨栈自修复");
    expect(composer.value).toBe("在表单、接口与列表支持 low / medium / high 优先级");
    fireEvent.click(screen.getByRole("button", { name: /模拟执行/ }));
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
    const restored = await screen.findByLabelText("Autonomous requirement");
    expect(restored.value).toBe(liveDraft);
    expect(screen.getByRole("button", { name: "搜索忽略大小写" }).className).toContain("selected");
    expect(screen.getByRole("button", { name: /开始执行/ }).disabled).toBe(false);
    expect(submitAutonomousRun).not.toHaveBeenCalled();
  });

  test("pending live creation does not block the demo button or either Enter modifier", async () => {
    let resolveCreate;
    const created = createRun({ id: "pending-live-create", status: "running", requirement: "pending live requirement" });
    submitAutonomousRun.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    fetchTask.mockResolvedValue({ run: created });
    render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(composer, { target: { value: "pending live requirement" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    await waitFor(() => expect(submitAutonomousRun).toHaveBeenCalledTimes(1));

    armComposerPreset("演示 1 · 精准修复");
    const simulate = screen.getByRole("button", { name: /模拟执行/ });
    expect(simulate.disabled).toBe(false);
    fireEvent.click(simulate);
    expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
    let returnedComposer = await screen.findByLabelText("Autonomous requirement");

    for (const modifier of ["metaKey", "ctrlKey"]) {
      armComposerPreset("演示 2 · 跨栈自修复");
      returnedComposer = screen.getByLabelText("Autonomous requirement");
      fireEvent.keyDown(returnedComposer, { key: "Enter", [modifier]: true });
      expect(screen.getByText("预设演示 · 离线回放")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      fireEvent.click(screen.getByRole("button", { name: "退出演示" }));
      returnedComposer = await screen.findByLabelText("Autonomous requirement");
    }

    // While live create is still unresolved after demo exit, neither click nor keyboard can start a duplicate create
    const liveSubmitButton = screen.getByRole("button", { name: /正在启动/ });
    expect(liveSubmitButton.disabled).toBe(true);
    fireEvent.click(liveSubmitButton);
    fireEvent.keyDown(returnedComposer, { key: "Enter", metaKey: true });
    fireEvent.keyDown(returnedComposer, { key: "Enter", ctrlKey: true });
    expect(submitAutonomousRun).toHaveBeenCalledTimes(1);

    await act(async () => resolveCreate({ run: created }));
    await waitFor(() => expect(screen.getByRole("button", { name: /选择任务：pending live requirement/ })).toBeTruthy());
    expect(fetchTask).toHaveBeenCalledWith("pending-live-create");
    expect(submitAutonomousRun).toHaveBeenCalledTimes(1);
  });

  test("resolving a live create while a preset is armed disarms the preset", async () => {
    let resolveCreate;
    const created = createRun({ id: "direct-create-disarm", requirement: "direct live create", status: "failed" });
    submitAutonomousRun.mockReturnValueOnce(new Promise((resolve) => { resolveCreate = resolve; }));
    fetchTasks.mockResolvedValue({ tasks: [] });
    fetchTask.mockResolvedValue({ run: created });
    render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.change(composer, { target: { value: "direct live create" } });
    fireEvent.click(screen.getByRole("button", { name: /开始执行/ }));
    armComposerPreset("演示 1 · 精准修复");
    expect(screen.getByRole("button", { name: /模拟执行/ })).toBeTruthy();
    await act(async () => resolveCreate({ run: created }));
    await screen.findByRole("button", { name: "修改配置并重试" });
    fireEvent.click(screen.getByRole("button", { name: "修改配置并重试" }));
    expect(screen.getByLabelText("Autonomous requirement").value).toBe("direct live create");
    expect(screen.getByRole("button", { name: /开始执行/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /模拟执行/ })).toBeNull();
  });

  test("initial live auto-selection disarms an armed preset before retrying a failed run", async () => {
    let resolveInitialTasks;
    const running = createRun({ id: "initial-running", requirement: "failed live requirement", status: "running" });
    const failed = createRun({ id: "initial-running", requirement: "failed live requirement", status: "failed" });
    fetchTasks.mockReturnValueOnce(new Promise((resolve) => { resolveInitialTasks = resolve; })).mockResolvedValue({ tasks: [failed] });
    fetchTask.mockResolvedValue({ run: failed });
    render(<CodingRunWorkbench />);
    armComposerPreset("演示 1 · 精准修复");
    await act(async () => resolveInitialTasks({ tasks: [running] }));
    await screen.findByRole("button", { name: "修改配置并重试" });
    fireEvent.click(screen.getByRole("button", { name: "修改配置并重试" }));
    const composer = screen.getByLabelText("Autonomous requirement");
    expect(composer.value).toBe("failed live requirement");
    expect(screen.getByRole("button", { name: /开始执行/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /模拟执行/ })).toBeNull();
  });

  test("left rail arms from empty composer and voice, new task, and history selection disarm", async () => {
    class SpeechRecognitionMock {
      static instances = [];
      constructor() { SpeechRecognitionMock.instances.push(this); }
      start() {}
      stop() { this.onend?.(); }
    }
    vi.stubGlobal("SpeechRecognition", SpeechRecognitionMock);
    render(<CodingRunWorkbench />);
    const composer = await screen.findByLabelText("Autonomous requirement");
    fireEvent.click(within(screen.getByLabelText("评委演示")).getByRole("button", { name: /演示 1 · 精准修复/ }));
    expect(composer.value).toBe(DEMO_SCENARIOS[0].requirement);
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const recognition = SpeechRecognitionMock.instances[0];
    act(() => recognition.onresult({ resultIndex: 0, results: [{ 0: { transcript: "语音补充" }, isFinal: true }] }));
    expect(screen.queryByRole("button", { name: /模拟执行/ })).toBeNull();
    expect(composer.value).toContain("语音补充");

    armComposerPreset("演示 1 · 精准修复");
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect(screen.queryByRole("button", { name: /模拟执行/ })).toBeNull();
  });

  test("selecting live history disarms a composer preset", async () => {
    const run = createRun({ id: "history-disarm", status: "running" });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    render(<CodingRunWorkbench />);
    await screen.findByRole("button", { name: /选择任务：Add a compact delivery summary/ });
    fireEvent.click(screen.getByRole("button", { name: "+ 新建任务" }));
    armComposerPreset("演示 1 · 精准修复");
    expect(screen.getByRole("button", { name: /模拟执行/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /选择任务：Add a compact delivery summary/ }));
    expect(screen.queryByRole("button", { name: /模拟执行/ })).toBeNull();
  });

  test("demo trace uses cumulative recorded spans, duration, and stage-specific badges while preserving live latency", () => {
    const bugfixSnap = projectDemoSnapshot(DEMO_SCENARIOS[0], DEMO_SCENARIOS[0].steps.length - 1);
    const { container, unmount } = render(<TraceWaterfallPanel run={bugfixSnap.run} />);
    expect(screen.getByText("14,000 ms")).toBeTruthy();
    expect(container.querySelectorAll(".trace-span-row")).toHaveLength(DEMO_SCENARIOS[0].steps.length);
    expect(container.querySelectorAll(".trace-kind-badge--gate")).toHaveLength(3); // plan + delivery request + approval grant
    expect(container.querySelectorAll(".trace-kind-badge--verification")).toHaveLength(1);
    expect(container.querySelectorAll(".trace-kind-badge--delivery")).toHaveLength(1); // simulated commit
    expect(container.querySelectorAll(".trace-kind-badge--model")).toHaveLength(0);
    unmount();

    const followupSnap = projectDemoSnapshot(DEMO_SCENARIOS[2], DEMO_SCENARIOS[2].steps.length - 1);
    const followupView = render(<TraceWaterfallPanel run={followupSnap.run} />);
    expect(followupView.container.querySelectorAll(".trace-kind-badge--gate")).toHaveLength(3); // plan + gen1 approval + followup gate
    expect(followupView.container.querySelectorAll(".trace-kind-badge--delivery")).toHaveLength(1); // gen2 preview
    expect(followupView.container.querySelectorAll(".trace-kind-badge--verification")).toHaveLength(2);
    followupView.unmount();

    // Live run without usage.latencyMs must stay 0 ms even if trace.totalDurationMs exists
    render(<TraceWaterfallPanel run={{ usage: { turns: 1 }, trace: { totalDurationMs: 9999 } }} />);
    expect(screen.getByText("0 ms")).toBeTruthy();
  });
});
