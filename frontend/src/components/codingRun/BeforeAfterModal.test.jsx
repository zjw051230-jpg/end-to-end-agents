// @vitest-environment jsdom
import React from "react";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import BeforeAfterModal from "./BeforeAfterModal";
import { DEMO_SCENARIOS } from "./demoScenarios";

const scenario = (id) => DEMO_SCENARIOS.find((item) => item.id === id);
function renderModal(id = "demo-bugfix", snapshot = { hasPatchAtCursor: true }, props = {}) {
  return render(<BeforeAfterModal open scenario={scenario(id)} snapshot={snapshot} onClose={vi.fn()} onOpenFullDiff={vi.fn()} {...props} />);
}

describe("BeforeAfterModal", () => {
  test("provides an accessible dialog, Escape dismissal, focus restoration, and keyboard tabs", () => {
    const opener = document.createElement("button"); opener.textContent = "Open"; document.body.appendChild(opener); opener.focus();
    const onClose = vi.fn();
    const scenarioData = scenario("demo-bugfix");
    const rendered = render(<BeforeAfterModal open scenario={scenarioData} snapshot={{ hasPatchAtCursor: true }} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: /精准修复/ });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByRole("tab", { name: "模拟界面对比" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("tab", { name: "模拟界面对比" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "代码与测试对比" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    rendered.rerender(<BeforeAfterModal open={false} scenario={scenarioData} snapshot={{ hasPatchAtCursor: true }} onClose={onClose} />);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  test("focuses synchronously, traps both Tab directions from outside, restores on unmount, and hands focus to diff", () => {
    const opener = document.createElement("button"); opener.textContent = "Open modal"; document.body.appendChild(opener); opener.focus();
    const rendered = render(<BeforeAfterModal open scenario={scenario("demo-cross-stack")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} onOpenFullDiff={vi.fn()} />);
    const dialog = screen.getByRole("dialog");
    const controls = [...dialog.querySelectorAll("button, input, select")];
    expect(document.activeElement).toBe(controls[0]);
    opener.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    opener.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(controls[controls.length - 1]);
    rendered.unmount();
    expect(document.activeElement).toBe(opener);

    const onOpenFullDiff = vi.fn();
    const second = render(<BeforeAfterModal open scenario={scenario("demo-cross-stack")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} onOpenFullDiff={onOpenFullDiff} />);
    fireEvent.click(screen.getByRole("tab", { name: "代码与测试对比" }));
    fireEvent.click(screen.getByRole("button", { name: /打开完整代码 Diff/ }));
    expect(onOpenFullDiff).toHaveBeenCalledOnce();
    second.rerender(<BeforeAfterModal open={false} scenario={scenario("demo-cross-stack")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} onOpenFullDiff={onOpenFullDiff} />);
    expect(document.activeElement).not.toBe(opener);
    second.unmount();
    opener.remove();
  });

  test("searches demo 1 in both panels, highlights the after match, and resets inputs", () => {
    renderModal();
    expect(screen.getAllByText("0 条匹配")).toHaveLength(1);
    expect(screen.getAllByText("1 条匹配")).toHaveLength(1);
    const fields = screen.getAllByRole("textbox", { name: "搜索任务" });
    fields.forEach((field) => fireEvent.change(field, { target: { value: "REQUEST" } }));
    expect(screen.getAllByText("0 条匹配")).toHaveLength(1);
    expect(screen.getAllByText("2 条匹配")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "重置演示输入" }));
    expect(screen.getAllByRole("textbox", { name: "搜索任务" })[0].value).toBe("Dashboard");
    expect(screen.getAllByText("1 条匹配")).toHaveLength(1);
  });

  test("filters and creates demo 2 issues without submitting navigation, and toggles demo 3 archived counts", () => {
    const demoTwo = renderModal("demo-cross-stack");
    const priorityFilter = screen.getByRole("combobox", { name: "优先级筛选" });
    expect(priorityFilter.style.height).toBe("34px");
    expect(priorityFilter.style.whiteSpace).toBe("nowrap");
    fireEvent.change(priorityFilter, { target: { value: "High" } });
    expect(screen.getAllByText("Improve dashboard filters")).toHaveLength(2);
    expect(screen.getAllByText("Add request retry guide")).toHaveLength(1); // baseline remains unfiltered
    fireEvent.change(screen.getByRole("combobox", { name: "优先级筛选" }), { target: { value: "全部" } });
    fireEvent.change(screen.getByRole("textbox", { name: "新任务标题" }), { target: { value: "Judge added task" } });
    const newPriority = screen.getByRole("combobox", { name: "新任务优先级" });
    expect(newPriority.style.height).toBe("34px");
    fireEvent.change(newPriority, { target: { value: "high" } });
    const form = screen.getByRole("textbox", { name: "新任务标题" }).closest("form");
    const submit = createEvent.submit(form, { bubbles: true, cancelable: true });
    fireEvent(form, submit);
    expect(submit.defaultPrevented).toBe(true);
    expect(screen.getAllByText("Judge added task")).toHaveLength(2);
    expect(screen.getAllByText("4 条任务")).toHaveLength(2);

    demoTwo.unmount();
    const { unmount } = render(<BeforeAfterModal open scenario={scenario("demo-vague-followup")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} />);
    expect(screen.getByText("总任务数: 6")).toBeTruthy();
    expect(screen.getByText("活跃任务: 4")).toBeTruthy();
    expect(screen.getByText("已归档: 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /包含已归档/ }));
    expect(screen.getByText("活跃任务: 6")).toBeTruthy();
    expect(screen.getByText("当前统计范围：包含活跃与已归档")).toBeTruthy();
    unmount();
  });

  test("uses honest labels and gates full diff until the patch exists", () => {
    const onOpenFullDiff = vi.fn();
    const { rerender } = renderModal("demo-cross-stack", { hasPatchAtCursor: false }, { onOpenFullDiff });
    expect(screen.getAllByText("模拟界面").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("tab", { name: "代码与测试对比" }));
    expect(screen.getAllByText("预设验证记录")).toHaveLength(2);
    expect(screen.getByText("目标效果预览（当前步骤尚未生成补丁）")).toBeTruthy();
    const diffButton = screen.getByRole("button", { name: /打开完整代码 Diff/ });
    expect(diffButton.disabled).toBe(true);
    rerender(<BeforeAfterModal open scenario={scenario("demo-cross-stack")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} onOpenFullDiff={onOpenFullDiff} />);
    expect(screen.getByRole("button", { name: /打开完整代码 Diff/ }).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /打开完整代码 Diff/ }));
    expect(onOpenFullDiff).toHaveBeenCalledOnce();
  });

  test("renders the explicit evidence counts and scope notes for demos 2 and 3", () => {
    const { rerender } = renderModal("demo-cross-stack");
    fireEvent.click(screen.getByRole("tab", { name: "代码与测试对比" }));
    expect(screen.getByText(/40\/42 通过：字段键序与默认值断言失败/)).toBeTruthy();
    expect(screen.getByText(/44\/44 通过 · 312 ms/)).toBeTruthy();
    expect(screen.getByText(/测试总数从 42 增至 44/)).toBeTruthy();
    rerender(<BeforeAfterModal open scenario={scenario("demo-vague-followup")} snapshot={{ hasPatchAtCursor: true }} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("tab", { name: "代码与测试对比" }));
    expect(screen.getByText(/38\/38 通过 · 第一代审批待提交/)).toBeTruthy();
    expect(screen.getByText(/40\/40 通过 · 第二代补丁/)).toBeTruthy();
    expect(screen.getByText(/第一代 38\/38 通过后/)).toBeTruthy();
  });
});
