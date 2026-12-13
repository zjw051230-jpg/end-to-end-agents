// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  approveRunGate,
  cancelRun,
  deliveryCommit,
  deliveryPreview,
  fetchRunEvents,
  fetchTask,
  fetchTasks,
  submitAutonomousRun,
} from "../../lib/apiClient";
import { CodingRunWorkbench } from "./CodingRunWorkbench";

vi.mock("../../lib/apiClient", () => ({
  approveRunGate: vi.fn(),
  cancelRun: vi.fn(),
  deliveryCommit: vi.fn(),
  deliveryPreview: vi.fn(),
  fetchArtifactContent: vi.fn(),
  fetchRunEvents: vi.fn(),
  fetchTask: vi.fn(),
  fetchTasks: vi.fn(),
  getRunEventsUrl: vi.fn((runId) => `/api/ai/tasks/${runId}/events`),
  submitAutonomousRun: vi.fn(),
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

describe("CodingRunWorkbench", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    fetchTasks.mockResolvedValue({ tasks: [] });
    fetchRunEvents.mockResolvedValue({ events: [] });
    fetchTask.mockResolvedValue({ task: createRun() });
    deliveryPreview.mockResolvedValue({ delivery: null });
    approveRunGate.mockResolvedValue({ run: createRun({ status: "running", pendingGate: null }) });
    cancelRun.mockResolvedValue({ run: createRun({ status: "cancelled" }) });
    deliveryCommit.mockResolvedValue({ task: createRun({ status: "committed" }), delivery: { status: "committed" } });
  });

  test("rehydrates a persisted plan approval and approves the plan gate", async () => {
    const run = createRun();
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });

    render(<CodingRunWorkbench config={{ targetRepoPath: "/workspace/demo" }} />);

    expect(await screen.findByText("Plan approval needed")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Update the delivery summary view." })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve Plan" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve Plan" }));

    await waitFor(() => {
      expect(approveRunGate).toHaveBeenCalledWith("run-001", { gate: "plan", decision: "approve" });
    });
  });

  test("submits an autonomous run and streams events into activity and telemetry", async () => {
    const Source = MockEventSource();
    vi.stubGlobal("EventSource", Source);
    const run = createRun({ id: "run-live", status: "running", plan: null });
    submitAutonomousRun.mockResolvedValue({ run });
    fetchTask.mockResolvedValue({ task: run });

    render(<CodingRunWorkbench />);
    fireEvent.change(screen.getByLabelText("Autonomous requirement"), { target: { value: "Add a concise task summary" } });
    fireEvent.click(screen.getByRole("button", { name: "Start Autonomous Run" }));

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

    expect(await screen.findByText("search_files · Found two matching components")).toBeTruthy();
    const telemetry = screen.getByRole("region", { name: "Telemetry" });
    expect(within(telemetry).getByText("Tool calls").parentElement.textContent).toContain("1");
    expect(within(telemetry).getByText("Total tokens").parentElement.textContent).toContain("640");
    expect(within(telemetry).getByText("Cached tokens").parentElement.textContent).toContain("120");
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
    fireEvent.click(await screen.findByRole("tab", { name: "Changes" }));
    expect(await screen.findByText("-const label = 'Old';")).toBeTruthy();
    expect(screen.getByText("+const label = 'Ready';")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Verify & Logs" }));
    expect(screen.getByRole("heading", { name: "Verification receipt" })).toBeTruthy();
    expect(screen.getByText("full")).toBeTruthy();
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
      remoteDisabled: true,
    } });
    approveRunGate.mockResolvedValue({ run: approvedRun });
    deliveryCommit.mockResolvedValue({
      task: createRun({ ...approvedRun, status: "committed", delivery: { commitHash } }),
      delivery: { status: "committed", commitHash, remoteDisabled: true },
    });

    render(<CodingRunWorkbench />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve Delivery" }));

    await waitFor(() => {
      expect(approveRunGate).toHaveBeenCalledWith("run-delivery", {
        gate: "delivery",
        decision: "approve",
        expectedPatchHash: patchHash,
      });
    });
    const createCommitButton = await screen.findByRole("button", { name: "Create Isolated Commit" });
    await waitFor(() => expect(createCommitButton.disabled).toBe(false));
    fireEvent.click(createCommitButton);

    await waitFor(() => expect(deliveryCommit).toHaveBeenCalledWith("run-delivery"));
    await waitFor(() => expect(within(screen.getByLabelText("Delivery actions")).getByText(`Committed ${commitHash.slice(0, 8)}`)).toBeTruthy());
    expect(screen.getByText("Remote Push/PR disabled in sandbox")).toBeTruthy();
    expect(deliveryCommit).toHaveBeenCalledWith("run-delivery");
  });

  test("cancels an active run from the delivery dock", async () => {
    const run = createRun({ id: "run-active", status: "running", plan: null });
    fetchTasks.mockResolvedValue({ tasks: [run] });
    fetchTask.mockResolvedValue({ task: run });
    const cancelledRun = createRun({ id: "run-active", status: "cancelled", plan: null });
    cancelRun.mockResolvedValue({ run: cancelledRun });

    render(<CodingRunWorkbench />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Run" }));

    await waitFor(() => {
      expect(cancelRun).toHaveBeenCalledWith("run-active", "Cancelled from the delivery workbench");
    });
    await waitFor(() => expect(within(screen.getByLabelText("Delivery actions")).getByText("Cancelled")).toBeTruthy());
  });
});
