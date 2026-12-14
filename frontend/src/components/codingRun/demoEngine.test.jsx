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
      expect(events.filter((item) => item.type === "tool.completed" && item.payload.tool === "edit_file").every((item) => typeof item.payload.relativePath === "string" && item.payload.relativePath.length > 0)).toBe(true);
      for (const step of scenario.steps) {
        expect(Object.keys(step.statePatch)).toEqual(expect.arrayContaining(["status", "plan", "patchSummary", "patchText", "changedFiles", "additions", "deletions", "latestVerificationReceipt", "reviewGeneration", "approvals", "pendingGate", "spans", "timeline", "usage"]));
        expect(step.judgeNote).toEqual(expect.objectContaining({ headline: expect.any(String), summary: expect.any(String), mechanism: expect.any(String), moduleRef: expect.any(String), highlight: expect.any(String) }));
        expect(step.delayMs).toBeGreaterThanOrEqual(0);
      }
      expect(scenario.beforeAfter.editStepIndex).toBe(2);
      expect(scenario.beforeAfter.evidenceComparison.testExpansionNote).toBeTruthy();
    }
    expect(DEMO_SCENARIOS.every((scenario) => scenario.steps.reduce((sum, step) => sum + step.delayMs, 0) <= 35000)).toBe(true);
    for (const scenario of DEMO_SCENARIOS) {
      const final = projectDemoSnapshot(scenario, scenario.steps.length - 1);
      expect(final.patchText).toMatch(/^diff --git /m);
      expect(final.patchText).toContain("--- a/");
      expect(final.patchText).toContain("+++ b/");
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
});

describe("useDemoPlayback", () => {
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
    act(() => vi.advanceTimersByTime(900));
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

  test("intentional stop resets synchronously even when the browser never emits onend", () => {
    const instances = installRecognition();
    const { result } = renderHook(() => useVoiceInput());
    act(() => result.current.start());
    expect(result.current.listening).toBe(true);
    act(() => result.current.stop());
    expect(result.current.listening).toBe(false);
    expect(result.current.interimText).toBe("");
    expect(instances[0].stopCalled).toBe(true);
    expect(instances[0].onend).toBeNull();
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
});
