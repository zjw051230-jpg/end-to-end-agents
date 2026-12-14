// @vitest-environment jsdom
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DEMO_SCENARIOS } from "./demoScenarios";
import { projectDemoSnapshot, useDemoPlayback } from "./demoPlayback";
import { useVoiceInput } from "./useVoiceInput";

afterEach(() => {
  vi.useRealTimers();
  delete window.SpeechRecognition;
  delete window.webkitSpeechRecognition;
});

describe("curated demo fixtures", () => {
  test("three scenarios have fixed time, ordered events, scoped edits, and valid verification identities", () => {
    expect(DEMO_SCENARIOS.map((scenario) => scenario.steps.length)).toEqual([7, 9, 9]);
    for (const scenario of DEMO_SCENARIOS) {
      const events = scenario.steps.flatMap((step) => step.events);
      expect(events.map((item) => item.seq)).toEqual([...events.map((item) => item.seq)].sort((a, b) => a - b));
      expect(new Set(events.map((item) => item.seq)).size).toBe(events.length);
      expect(events.every((item) => item.timestamp === "2026-04-18T09:30:00.000Z")).toBe(true);
      const verificationIds = events.filter((item) => item.type === "verification.completed").map((item) => item.verificationId);
      expect(verificationIds.every(Boolean)).toBe(true);
      expect(new Set(verificationIds).size).toBe(verificationIds.length);
      let currentPatchHash = "";
      let currentReviewGeneration = 0;
      for (const step of scenario.steps) {
        if (step.statePatch.patchSummary?.patchHash) currentPatchHash = step.statePatch.patchSummary.patchHash;
        if (step.statePatch.reviewGeneration !== undefined) currentReviewGeneration = Number(step.statePatch.reviewGeneration);
        for (const item of step.events) {
          if (item.type === "verification.completed") {
            const receipt = item.payload?.receipt || item.payload;
            expect(receipt.patchHash || item.payload?.patchHash).toBe(currentPatchHash);
            const eventGeneration = item.payload.reviewGeneration ?? receipt.reviewGeneration;
            expect(eventGeneration).toBeDefined();
            expect(Number(eventGeneration)).toBe(currentReviewGeneration);
          }
          if (item.type === "delivery.preview_ready") {
            expect(item.payload.patchHash).toBe(currentPatchHash);
            expect(item.payload.reviewGeneration).toBeDefined();
            expect(Number(item.payload.reviewGeneration)).toBe(currentReviewGeneration);
          }
        }
      }
      expect(events.filter((item) => item.type === "tool.completed" && item.payload.tool === "edit_file").every((item) => typeof item.payload.relativePath === "string" && item.payload.relativePath.length > 0)).toBe(true);
      for (const step of scenario.steps) {
        expect(Object.keys(step.statePatch)).toEqual(expect.arrayContaining(["status", "plan", "patchSummary", "patchText", "changedFiles", "additions", "deletions", "latestVerificationReceipt", "reviewGeneration", "approvals", "pendingGate", "spans", "timeline", "usage"]));
        expect(step.judgeNote).toEqual(expect.objectContaining({ headline: expect.any(String), summary: expect.any(String), mechanism: expect.any(String), moduleRef: expect.any(String), highlight: expect.any(String) }));
        expect(step.delayMs).toBeGreaterThanOrEqual(0);
      }
      expect(scenario.beforeAfter.editStepIndex).toBe(2);
      expect(scenario.beforeAfter.evidenceComparison.testExpansionNote).toBeTruthy();
    }
    const scenarioCopy = DEMO_SCENARIOS.flatMap((scenario) => [scenario.title, scenario.subtitle, scenario.requirement, ...scenario.steps.flatMap((step) => [step.timelineLabel, step.judgeNote?.headline, step.judgeNote?.summary, step.judgeNote?.mechanism, step.judgeNote?.moduleRef, step.judgeNote?.highlight])]).join(" ");
    expect(scenarioCopy).not.toMatch(/评委|不耗额度|离线预制|仅作模拟|不执行 Git/);
    expect(DEMO_SCENARIOS.every((scenario) => scenario.steps.reduce((sum, step) => sum + step.delayMs, 0) <= 35000)).toBe(true);
    for (const scenario of DEMO_SCENARIOS) {
      const final = projectDemoSnapshot(scenario, scenario.steps.length - 1);
      expect(final.patchText).toMatch(/^diff --git /m);
      expect(final.patchText).toContain("--- a/");
      expect(final.patchText).toContain("+++ b/");
    }
  });

  test("recorded steps expose monotonic video clocks and cumulative trace spans", () => {
    for (const scenario of DEMO_SCENARIOS) {
      const seconds = scenario.steps.map((step) => step.elapsedSec);
      expect(seconds.every(Number.isInteger)).toBe(true);
      expect(seconds[0]).toBe(0);
      expect(seconds.every((value, index) => index === 0 || value >= seconds[index - 1])).toBe(true);
      scenario.steps.forEach((step, index) => {
        expect(step.timelineLabel).toBeTruthy();
        expect(step.statePatch.trace.totalDurationMs).toBe(step.elapsedSec * 1000);
        expect(step.statePatch.trace.spans.length).toBe(index + 1);
      });
      const projected = projectDemoSnapshot(scenario, 0);
      expect(projected.timelineNodes).toHaveLength(scenario.steps.length);
      expect(projected.elapsedSec).toBe(0);
      expect(projected.totalDurationSec).toBe(seconds.at(-1));
    }
  });

  test("projection rewinds without leaking future patch, receipt, approval, or follow-up state", () => {
    for (const scenario of DEMO_SCENARIOS) {
      const final = projectDemoSnapshot(scenario, 999);
      for (let cursor = 0; cursor < scenario.steps.length; cursor += 1) {
        const fromReplay = projectDemoSnapshot(scenario, cursor);
        expect(fromReplay).toEqual(projectDemoSnapshot(scenario, cursor));
        if (cursor < scenario.beforeAfter.editStepIndex) {
          expect(fromReplay.patchText).toBe("");
          expect(fromReplay.delivery).toBeNull();
        }
        expect(fromReplay.events.length).toBeLessThanOrEqual(final.events.length);
      }
    }
    const scenario = DEMO_SCENARIOS.find((item) => item.id === "demo-vague-followup");
    const generationOne = projectDemoSnapshot(scenario, 4);
    expect(generationOne.run.reviewGeneration).toBe(1);
    expect(generationOne.run.approvals.delivery).toMatchObject({ reviewGeneration: 1 });
    const generationTwo = projectDemoSnapshot(scenario, 5);
    expect(generationTwo.run.reviewGeneration).toBe(2);
    expect(generationTwo.run.approvals).toEqual({});
    expect(generationTwo.events.some((item) => item.type === "approval.invalidated")).toBe(true);
    expect(projectDemoSnapshot(scenario, 4)).toEqual(generationOne);
  });

  test("verification and preview readiness require the current generation and explicit patch hash", () => {
    const hash = "reused-patch-hash";
    const event = (type, seq, payload) => ({ type, seq, payload });
    const scenario = {
      id: "generation-binding", requirement: "review generation binding", steps: [
        { id: "patch", phase: "coding", progressStage: 2, blockKind: "coding", delayMs: 0,
          statePatch: { status: "running", reviewGeneration: 2, patchSummary: { patchHash: hash, changedFiles: ["src/a.js"] }, patchText: "diff --git a/src/a.js b/src/a.js" },
          events: [
            event("verification.completed", 1, { reviewGeneration: 1, receipt: { passed: true, patchHash: hash } }),
            event("delivery.preview_ready", 2, { reviewGeneration: 1, patchHash: hash, checklist: { ready: true } }),
            event("verification.completed", 3, { receipt: { passed: true } }),
          ] },
        { id: "review", phase: "delivery", progressStage: 3, blockKind: "delivery", delayMs: 0,
          judgeNote: { summary: "Review projection" },
          statePatch: { status: "verified", reviewGeneration: 2 },
          events: [
            event("verification.completed", 4, { reviewGeneration: 2, receipt: { passed: true, patchHash: hash } }),
            event("delivery.preview_ready", 5, { reviewGeneration: 2, patchHash: hash, checklist: { ready: true } }),
            event("verification.completed", 6, { reviewGeneration: 2, receipt: { passed: false, patchHash: hash } }),
          ] },
      ],
    };
    const beforeCurrentReceipt = projectDemoSnapshot(scenario, 0);
    expect(beforeCurrentReceipt.delivery.checklist.ready).toBe(false);
    const afterFailedReceipt = projectDemoSnapshot(scenario, 1);
    expect(afterFailedReceipt.delivery.checklist.ready).toBe(false);
    expect(afterFailedReceipt.delivery.status).toBe("pending_verification");
  });

  test("rejects missing or malformed reviewGeneration for verification/preview and preserves valid preview against stale preview", () => {
    const hash = "sha256:explicit-gen-hash";
    const event = (type, seq, payload) => ({ seq, timestamp: "2026-04-15T10:00:00Z", type, payload });
    const scenario = {
      id: "explicit-generation-binding", requirement: "explicit reviewGeneration", steps: [
        { id: "bad-verify-gen", phase: "delivery", progressStage: 3, blockKind: "delivery", delayMs: 0,
          judgeNote: { summary: "Missing/malformed verification generation" },
          statePatch: { status: "verified", reviewGeneration: 1, patchSummary: { patchHash: hash, changedFiles: ["src/a.js"] }, patchText: "diff --git a/src/a.js b/src/a.js" },
          events: [
            event("verification.completed", 1, { receipt: { passed: true, patchHash: hash } }),
            event("verification.completed", 2, { reviewGeneration: true, receipt: { passed: true, patchHash: hash } }),
            event("verification.completed", 3, { reviewGeneration: [1], receipt: { passed: true, patchHash: hash } }),
            event("delivery.preview_ready", 4, { reviewGeneration: 1, patchHash: hash, checklist: { ready: true, tag: "blocked" } }),
          ] },
        { id: "bad-preview-gen", phase: "delivery", progressStage: 3, blockKind: "delivery", delayMs: 0,
          judgeNote: { summary: "Valid verification with missing/malformed preview generation" },
          statePatch: { status: "verified", reviewGeneration: 1 },
          events: [
            event("verification.completed", 5, { reviewGeneration: 1, receipt: { passed: true, patchHash: hash } }),
            event("delivery.preview_ready", 6, { patchHash: hash, checklist: { ready: true, tag: "missing" } }),
            event("delivery.preview_ready", 7, { reviewGeneration: true, patchHash: hash, checklist: { ready: true, tag: "bool" } }),
            event("delivery.preview_ready", 8, { reviewGeneration: [1], patchHash: hash, checklist: { ready: true, tag: "array" } }),
          ] },
        { id: "valid-then-stale", phase: "delivery", progressStage: 3, blockKind: "delivery", delayMs: 0,
          judgeNote: { summary: "Valid preview followed by stale preview" },
          statePatch: { status: "awaiting_delivery_approval", reviewGeneration: 2 },
          events: [
            event("verification.completed", 9, { reviewGeneration: 2, receipt: { passed: true, patchHash: hash } }),
            event("delivery.preview_ready", 10, { reviewGeneration: 2, patchHash: hash, checklist: { ready: true, tag: "current" } }),
            event("delivery.preview_ready", 11, { reviewGeneration: 1, patchHash: hash, checklist: { ready: true, tag: "stale" } }),
          ] },
      ],
    };
    expect(projectDemoSnapshot(scenario, 0).delivery.checklist.ready).toBe(false);
    expect(projectDemoSnapshot(scenario, 1).delivery.checklist.ready).toBe(false);
    const valid = projectDemoSnapshot(scenario, 2);
    expect(valid.delivery.checklist.ready).toBe(true);
    expect(valid.delivery.checklist.tag).toBe("current");
  });
});

describe("useDemoPlayback", () => {
  test("plays each recorded timeline at exact 1x and 2x timestamps and replaces replay timers", () => {
    vi.useFakeTimers();
    for (const scenario of DEMO_SCENARIOS) {
      for (const speed of [1, 2]) {
        const { result, unmount } = renderHook(() => useDemoPlayback());
        act(() => result.current.startScenario(scenario.id, { autoplay: true, autoAdvanceGates: true }));
        if (speed === 2) {
          act(() => result.current.setSpeed(2));
          act(() => result.current.play());
        }
        expect(vi.getTimerCount()).toBe(1);
        let elapsed = 0;
        for (let index = 1; index < scenario.steps.length; index += 1) {
          const interval = scenario.steps[index].elapsedSec - scenario.steps[index - 1].elapsedSec;
          act(() => vi.advanceTimersByTime(interval * 1000 / speed));
          elapsed += interval;
          expect(result.current.cursor).toBe(index);
          expect(result.current.projection.elapsedSec).toBe(scenario.steps[index].elapsedSec);
          expect(elapsed).toBe(scenario.steps[index].elapsedSec);
          if (index < scenario.steps.length - 1) expect(vi.getTimerCount()).toBe(1);
        }
        expect(result.current.status).toBe("completed");
        expect(vi.getTimerCount()).toBe(0);
        unmount();
      }
    }

    const { result, unmount } = renderHook(() => useDemoPlayback());
    act(() => result.current.startScenario("demo-bugfix", { autoplay: true, autoAdvanceGates: true }));
    expect(vi.getTimerCount()).toBe(1);
    act(() => result.current.replay({ autoplay: true }));
    expect(result.current.cursor).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("autoplay crosses approval gates and completes the full recording", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDemoPlayback());
    act(() => result.current.startScenario("demo-bugfix", { autoplay: true, autoAdvanceGates: true }));
    expect(result.current.status).toBe("playing");
    const scenario = DEMO_SCENARIOS.find((item) => item.id === "demo-bugfix");
    for (let index = 1; index < scenario.steps.length; index += 1) {
      const intervalMs = (scenario.steps[index].elapsedSec - scenario.steps[index - 1].elapsedSec) * 1000;
      act(() => vi.advanceTimersByTime(intervalMs - 1));
      expect(result.current.cursor).toBe(index - 1);
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.cursor).toBe(index);
    }
    expect(result.current.cursor).toBe(6);
    expect(result.current.status).toBe("completed");
    expect(vi.getTimerCount()).toBe(0);

    // Verify 2x exact interval boundary and that no projected span exceeds its node timestamp
    act(() => result.current.startScenario("demo-bugfix", { autoplay: true, autoAdvanceGates: true }));
    act(() => result.current.setSpeed(2));
    act(() => result.current.play());
    for (let index = 1; index < scenario.steps.length; index += 1) {
      const halfMs = ((scenario.steps[index].elapsedSec - scenario.steps[index - 1].elapsedSec) * 1000) / 2;
      act(() => vi.advanceTimersByTime(halfMs - 1));
      expect(result.current.cursor).toBe(index - 1);
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.cursor).toBe(index);
    }
    expect(result.current.status).toBe("completed");
    for (const demo of DEMO_SCENARIOS) {
      for (let cursor = 0; cursor < demo.steps.length; cursor += 1) {
        const snap = projectDemoSnapshot(demo, cursor);
        const limitMs = demo.steps[cursor].elapsedSec * 1000;
        for (const span of snap.run.trace.spans) {
          expect(span.startOffsetMs + span.durationMs).toBeLessThanOrEqual(limitMs);
        }
      }
    }
  });

  test("seek clamps to a step and cancels the active playback timer", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDemoPlayback());
    act(() => result.current.startScenario("demo-cross-stack", { autoplay: true, autoAdvanceGates: true }));
    expect(vi.getTimerCount()).toBe(1);
    act(() => result.current.seek(4));
    expect(result.current.cursor).toBe(4);
    expect(result.current.status).toBe("paused");
    expect(vi.getTimerCount()).toBe(0);
    act(() => result.current.seek(999));
    expect(result.current.cursor).toBe(8);
    expect(result.current.status).toBe("completed");
  });

  test("autoplay stops at gates and either gate control advances exactly one step", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDemoPlayback());
    act(() => result.current.startScenario("demo-bugfix"));
    act(() => result.current.play());
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current.cursor).toBe(1);
    expect(result.current.status).toBe("waiting_gate");
    expect(vi.getTimerCount()).toBe(0);
    act(() => result.current.advanceGate());
    expect(result.current.cursor).toBe(2);
    expect(result.current.status).toBe("paused");
    act(() => result.current.next());
    expect(result.current.cursor).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    act(() => result.current.prev());
    expect(result.current.cursor).toBe(2);
  });

  test("pause, prev, speed change, exit, unmount, and skip all clean up timers", () => {
    vi.useFakeTimers();
    const hook = renderHook(() => useDemoPlayback());
    act(() => hook.result.current.startScenario("demo-cross-stack"));
    act(() => hook.result.current.play());
    expect(vi.getTimerCount()).toBe(1);
    act(() => hook.result.current.pause());
    expect(vi.getTimerCount()).toBe(0);
    act(() => hook.result.current.play());
    act(() => hook.result.current.prev());
    expect(vi.getTimerCount()).toBe(0);
    act(() => hook.result.current.play());
    act(() => hook.result.current.setSpeed(2));
    expect(vi.getTimerCount()).toBe(0);
    act(() => hook.result.current.play());
    act(() => hook.result.current.exit());
    expect(vi.getTimerCount()).toBe(0);
    act(() => hook.result.current.startScenario("demo-vague-followup"));
    act(() => hook.result.current.play());
    expect(vi.getTimerCount()).toBe(1);
    hook.unmount();
    expect(vi.getTimerCount()).toBe(0);

    const skipped = renderHook(() => useDemoPlayback());
    act(() => skipped.result.current.startScenario("demo-vague-followup"));
    act(() => skipped.result.current.skipToEnd());
    expect(skipped.result.current.status).toBe("completed");
    expect(skipped.result.current.cursor).toBe(8);
    expect(skipped.result.current.projection.run.isCompleted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    skipped.unmount();
  });

  test("speed change invalidates the old timer and starts one timer at the new speed", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDemoPlayback());
    act(() => result.current.startScenario("demo-bugfix"));
    act(() => result.current.play());
    act(() => result.current.setSpeed(2));
    expect(vi.getTimerCount()).toBe(0);
    act(() => result.current.play());
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.cursor).toBe(1);
  });
});

describe("useVoiceInput identity and cleanup", () => {
  function installRecognition() {
    const instances = [];
    class Recognition {
      constructor() { instances.push(this); }
      start() {}
      stop() { this.stopCalled = true; }
      abort() { this.abortCalled = true; }
    }
    window.SpeechRecognition = Recognition;
    return instances;
  }

  test("intentional stop keeps trailing final results until onend while stopping the UI", () => {
    const instances = installRecognition();
    const onTranscript = vi.fn();
    const { result } = renderHook(() => useVoiceInput({ onTranscript }));
    act(() => result.current.start());
    expect(result.current.listening).toBe(true);
    act(() => result.current.stop());
    expect(result.current.listening).toBe(false);
    expect(result.current.interimText).toBe("");
    expect(instances[0].stopCalled).toBe(true);
    expect(instances[0].onend).toEqual(expect.any(Function));
    act(() => instances[0].onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "最后一句" }], { isFinal: true })] }));
    expect(onTranscript).toHaveBeenCalledWith("最后一句");
    act(() => instances[0].onend());
    expect(instances[0].onresult).toBeNull();
  });

  test("stale callbacks cannot affect a restarted recognition session", () => {
    const instances = installRecognition();
    const onTranscript = vi.fn();
    const { result } = renderHook(() => useVoiceInput({ onTranscript }));
    act(() => result.current.start());
    const oldResult = instances[0].onresult;
    const oldEnd = instances[0].onend;
    const oldError = instances[0].onerror;
    act(() => result.current.stop());
    act(() => result.current.start());
    act(() => {
      oldResult({ resultIndex: 0, results: [[{ transcript: "stale" },],] });
      oldError({ error: "not-allowed" });
      oldEnd();
    });
    expect(result.current.listening).toBe(true);
    expect(result.current.interimText).toBe("");
    expect(result.current.error).toBe("");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  test("abort detaches handlers and stops the active instance", () => {
    const instances = installRecognition();
    const { result } = renderHook(() => useVoiceInput());
    act(() => result.current.start());
    const recognition = instances[0];
    act(() => result.current.abort());
    expect(result.current.listening).toBe(false);
    expect(recognition.abortCalled).toBe(true);
    expect(recognition.onresult).toBeNull();
    expect(recognition.onerror).toBeNull();
    expect(recognition.onend).toBeNull();
  });

  test("abort invalidates trailing results and unmount stops recognizers without abort", () => {
    const instances = installRecognition();
    const onTranscript = vi.fn();
    const hook = renderHook(() => useVoiceInput({ onTranscript }));
    act(() => hook.result.current.start());
    const stale = instances[0].onresult;
    act(() => hook.result.current.abort());
    act(() => stale({ resultIndex: 0, results: [Object.assign([{ transcript: "ignored" }], { isFinal: true })] }));
    expect(onTranscript).not.toHaveBeenCalled();
    hook.unmount();

    const stopOnly = [];
    class StopOnly { constructor() { stopOnly.push(this); } start() {} stop() { this.stopped = true; } }
    window.SpeechRecognition = StopOnly;
    const cleanup = renderHook(() => useVoiceInput());
    act(() => cleanup.result.current.start());
    cleanup.unmount();
    expect(stopOnly[0].stopped).toBe(true);
  });
});

describe("demo projection readiness and generation fixtures", () => {
  test("patch presence does not imply delivery readiness", () => {
    const cross = DEMO_SCENARIOS.find((item) => item.id === "demo-cross-stack");
    const vague = DEMO_SCENARIOS.find((item) => item.id === "demo-vague-followup");
    [2, 3].forEach((cursor) => expect(projectDemoSnapshot(cross, cursor).delivery.checklist.ready).toBe(false));
    expect(projectDemoSnapshot(vague, 5).delivery.checklist.ready).toBe(false);
    expect(projectDemoSnapshot(cross, 7).delivery.checklist.ready).toBe(true);
    expect(projectDemoSnapshot(vague, 8).delivery.checklist.ready).toBe(true);
  });

  test("cross-stack repair changes its hash and includes the validation test; invalidation uses approved v1", () => {
    const cross = DEMO_SCENARIOS.find((item) => item.id === "demo-cross-stack");
    const failed = projectDemoSnapshot(cross, 3);
    const repaired = projectDemoSnapshot(cross, 5);
    expect(failed.run.patchSummary.patchHash).not.toBe(repaired.run.patchSummary.patchHash);
    expect(failed.patchText).not.toBe(repaired.patchText);
    expect(repaired.patchText).toContain("tests/domain/issueValidation.test.js");
    const vague = DEMO_SCENARIOS.find((item) => item.id === "demo-vague-followup");
    const v1Hash = projectDemoSnapshot(vague, 4).run.patchSummary.patchHash;
    expect(projectDemoSnapshot(vague, 5).events.find((item) => item.type === "run.followup").payload.invalidatedApproval.patchHash).toBe(v1Hash);
    expect(projectDemoSnapshot(vague, 4)).toEqual(projectDemoSnapshot(vague, 4));
  });
});
