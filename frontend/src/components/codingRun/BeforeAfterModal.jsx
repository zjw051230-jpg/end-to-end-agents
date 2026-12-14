import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CloseIcon, DiffCompareIcon } from "./StudioIcons.jsx";

const shellStyle = { position: "fixed", inset: 0, zIndex: 1000, background: "rgba(13, 20, 35, .62)", display: "grid", placeItems: "center", padding: 16 };
const cardStyle = { width: "min(1040px, 100%)", maxHeight: "min(90vh, 900px)", overflow: "auto", background: "#fff", borderRadius: 18, boxShadow: "0 24px 80px rgba(0,0,0,.28)", color: "#172033", padding: 22 };
const buttonStyle = { border: "1px solid #d7deea", borderRadius: 9, padding: "8px 12px", background: "#fff", color: "#26324a", cursor: "pointer", font: "inherit" };
const selectStyle = { appearance: "none", WebkitAppearance: "none", MozAppearance: "none", overflow: "hidden", backgroundColor: "#fff", border: "1px solid #ccd4e2", borderRadius: 8, height: 36, lineHeight: "34px", whiteSpace: "nowrap", padding: "0 30px 0 10px", backgroundImage: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%23475569' d='M2.5 4.25 6 7.75l3.5-3.5' stroke='%23475569' stroke-width='1.2' stroke-linecap='round' stroke-linejoin='round' fill-opacity='0'/%3E%3C/svg%3E\")", backgroundRepeat: "no-repeat", backgroundPosition: "right 10px center", backgroundSize: "12px 12px" };
const badgeStyle = { display: "inline-flex", borderRadius: 999, padding: "4px 9px", background: "#edf2ff", color: "#3d55a5", fontSize: 12, fontWeight: 700 };
const issueSeed = ["Keep dashboard filters in the URL", "Request retries preserve the session", "Improve request loading feedback"];

function Highlight({ text, query }) {
  if (!query || !text.toLowerCase().includes(query.toLowerCase())) return text;
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  return <>{text.slice(0, start)}<mark>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length)}</>;
}

function ScenarioMockup({ scenario, resetToken }) {
  const [query, setQuery] = useState("Dashboard");
  const [view, setView] = useState("both");
  const [priority, setPriority] = useState("全部");
  const [issues, setIssues] = useState([
    { title: "Improve dashboard filters", priority: "high" }, { title: "Add request retry guide", priority: "medium" }, { title: "Polish settings labels", priority: "low" },
  ]);
  const [newTitle, setNewTitle] = useState("");
  const [newPriority, setNewPriority] = useState("medium");
  const [includeArchived, setIncludeArchived] = useState(false);
  useEffect(() => {
    setQuery("Dashboard"); setView("both"); setPriority("全部"); setNewTitle(""); setNewPriority("medium"); setIncludeArchived(false);
    setIssues([{ title: "Improve dashboard filters", priority: "high" }, { title: "Add request retry guide", priority: "medium" }, { title: "Polish settings labels", priority: "low" }]);
  }, [scenario?.id, resetToken]);
  const isSearch = scenario.id === "demo-bugfix";
  const isPriority = scenario.id === "demo-cross-stack";
  const before = isSearch ? issueSeed.filter((item) => item.includes(query)) : isPriority ? issues : null;
  const after = isSearch ? issueSeed.filter((item) => item.toLowerCase().includes(query.toLowerCase())) : isPriority ? issues.filter((item) => priority === "全部" || item.priority === priority.toLowerCase()) : null;
  const visiblePanels = view === "before" ? ["before"] : view === "after" ? ["after"] : ["before", "after"];
  const panel = (side) => {
    const isAfter = side === "after";
    return <section key={side} aria-label={isAfter ? "修改后 · 优化效果" : "修改前 · 基线"} style={{ border: "1px solid #e0e5ef", borderRadius: 13, padding: 15, minWidth: 0, background: "#fbfcff" }}>
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 }}><strong>{isAfter ? "修改后 · 优化效果" : "修改前 · 基线"}</strong><span style={badgeStyle}>模拟界面</span></header>
      {isSearch && <><div style={{ color: "#647087", fontSize: 13, marginBottom: 9 }}>{isAfter ? "忽略大小写" : "区分大小写"}</div><label style={{ display: "block", fontSize: 13 }}>搜索任务<input aria-label="搜索任务" value={query} onChange={(e) => setQuery(e.target.value)} style={{ display: "block", width: "100%", boxSizing: "border-box", marginTop: 5, padding: 9, border: "1px solid #ccd4e2", borderRadius: 8 }} /></label><div aria-live="polite" style={{ marginTop: 12, fontWeight: 700 }}>{(isAfter ? after : before).length} 条匹配</div>{(isAfter ? after : before).length ? <ul style={{ paddingLeft: 20 }}>{(isAfter ? after : before).map((item) => <li key={item}>{isAfter ? <Highlight text={item} query={query} /> : item}</li>)}</ul> : <p role="status" style={{ color: "#758096" }}>暂无匹配任务</p>}</>}
      {isPriority && <>{isAfter && <label>优先级筛选<select aria-label="优先级筛选" value={priority} onChange={(e) => setPriority(e.target.value)} style={{ ...selectStyle, display: "block", boxSizing: "border-box", marginTop: 6, width: "100%" }}>{["全部", "High", "Medium", "Low"].map((v) => <option key={v}>{v}</option>)}</select></label>}<div aria-live="polite" style={{ marginTop: 12 }}>{(isAfter ? after : before).length} 条任务</div><ul style={{ paddingLeft: 20 }}>{(isAfter ? after : before).map((issue, i) => <li key={`${issue.title}-${i}`} style={{ margin: "8px 0" }}>{issue.title}{isAfter && <span style={{ ...badgeStyle, marginLeft: 7, background: issue.priority === "high" ? "#fee6e6" : issue.priority === "low" ? "#e7f5ec" : "#fff2d8", color: "#593f20" }}>{issue.priority}</span>}</li>)}</ul>{isAfter && <form onSubmit={(e) => { e.preventDefault(); if (!newTitle.trim()) return; setIssues((all) => [...all, { title: newTitle.trim(), priority: newPriority }]); setNewTitle(""); }}><label>快速新建<input aria-label="新任务标题" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="任务标题" style={{ display: "block", width: "100%", boxSizing: "border-box", margin: "5px 0", padding: 8, border: "1px solid #ccd4e2", borderRadius: 8 }} /></label><label>优先级<select aria-label="新任务优先级" value={newPriority} onChange={(e) => setNewPriority(e.target.value)} style={{ ...selectStyle, display: "block", boxSizing: "border-box", width: "100%", margin: "5px 0 9px" }}>{["high", "medium", "low"].map((v) => <option key={v}>{v}</option>)}</select></label><button type="submit" style={buttonStyle}>添加任务</button></form>}</>}
      {!isSearch && !isPriority && <>{isAfter ? <><strong>活跃任务: {includeArchived ? 6 : 4}</strong><p><span style={badgeStyle}>已归档: 2</span></p><div aria-live="polite">当前统计范围：{includeArchived ? "包含活跃与已归档" : "仅活跃任务"}</div><label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 9 }}><input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />包含已归档 (includeArchived=true)</label></> : <><strong>总任务数: 6</strong><p>统计包含已归档任务</p></>}</>}
    </section>;
  };
  return <div><div role="group" aria-label="比较视图" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>{[["both", "并排对比"], ["before", "仅看修改前"], ["after", "仅看修改后"]].map(([v, label]) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} style={{ ...buttonStyle, background: view === v ? "#edf2ff" : "#fff" }}>{label}</button>)}</div><div className="before-after-panels" style={{ display: "grid", gridTemplateColumns: view === "both" ? "repeat(2, minmax(0, 1fr))" : "minmax(0, 1fr)", gap: 12 }}>{visiblePanels.map(panel)}</div></div>;
}

export default function BeforeAfterModal({ open, scenario, snapshot, onClose, onOpenFullDiff }) {
  const [tab, setTab] = useState(0);
  const [resetToken, setResetToken] = useState(0);
  const dialogRef = useRef(null);
  const previousFocus = useRef(null);
  const transferredFocus = useRef(false);
  const wasOpen = useRef(false);
  const canOpenDiff = Boolean(snapshot?.hasPatchAtCursor);
  useLayoutEffect(() => {
    const active = Boolean(open && scenario);
    const firstFocusable = () => dialogRef.current?.querySelector("button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])");
    const restore = () => {
      if (!transferredFocus.current && previousFocus.current?.isConnected) previousFocus.current.focus?.();
    };
    if (active && !wasOpen.current) {
      previousFocus.current = document.activeElement;
      transferredFocus.current = false;
      setTab(0);
      firstFocusable()?.focus();
    }
    wasOpen.current = active;
    if (!active && previousFocus.current) restore();
    if (!active) previousFocus.current = null;
    if (!active) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = [...dialog.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])")];
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    const onFocusIn = (event) => {
      if (dialogRef.current && !dialogRef.current.contains(event.target)) firstFocusable()?.focus();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      if (wasOpen.current) {
        wasOpen.current = false;
        restore();
      }
    };
  }, [open, scenario]);
  if (!open || !scenario) return null;
  const evidence = scenario.beforeAfter?.evidenceComparison || {};
  const onDialogKeyDown = (event) => {
    if (event.key === "Escape") { event.preventDefault(); onClose?.(); return; }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (event.target?.getAttribute?.("role") === "tab") { event.preventDefault(); const nextTab = tab === 0 ? 1 : 0; setTab(nextTab); dialogRef.current?.querySelectorAll("[role='tab']")[nextTab]?.focus(); }
    }
  };
  const openDiff = () => { if (!canOpenDiff) return; transferredFocus.current = true; onOpenFullDiff?.(); };
  return <div style={shellStyle} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose?.(); }}><div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="before-after-modal-title" onKeyDown={onDialogKeyDown} style={cardStyle}>
    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}><div><span style={badgeStyle}>{scenario.subtitle || "前后对比"}</span><h2 id="before-after-modal-title" style={{ margin: "9px 0 4px" }}>{scenario.title}</h2></div><button type="button" aria-label="关闭前后对比" onClick={() => onClose?.()} style={buttonStyle}><CloseIcon /></button></div>
    <div role="tablist" aria-label="前后对比内容" style={{ display: "flex", gap: 8, borderBottom: "1px solid #e2e7ef", margin: "16px 0", paddingBottom: 10 }}>{["模拟界面对比", "代码与测试对比"].map((label, index) => <button type="button" role="tab" id={`before-after-tab-${index}`} aria-selected={tab === index} aria-controls={`before-after-panel-${index}`} tabIndex={tab === index ? 0 : -1} key={label} onClick={() => setTab(index)} style={{ ...buttonStyle, background: tab === index ? "#edf2ff" : "#fff" }}>{label}</button>)}</div>
    <div role="tabpanel" id={`before-after-panel-${tab}`} aria-labelledby={`before-after-tab-${tab}`}>{tab === 0 ? <><div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 12 }}><p style={{ margin: 0, color: "#58647a" }}>{scenario.beforeAfter?.productComparison?.title || scenario.subtitle}</p><button type="button" onClick={() => setResetToken((n) => n + 1)} style={buttonStyle}>重置演示输入</button></div><ScenarioMockup key={scenario.id} scenario={scenario} resetToken={resetToken} /></> : <><div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", gap: 12 }}><EvidenceCard label={evidence.beforeLabel || "修改前"} summary={evidence.beforeSummary} snippet={evidence.beforeSnippet} tests={evidence.beforeTestsText} /><EvidenceCard label={evidence.afterLabel || "修改后"} summary={evidence.afterSummary} snippet={evidence.afterSnippet} tests={evidence.afterTestsText} note={evidence.testExpansionNote} /></div><div style={{ marginTop: 14, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}><button type="button" onClick={openDiff} disabled={!canOpenDiff} style={{ ...buttonStyle, display: "inline-flex", alignItems: "center", gap: 7, background: canOpenDiff ? "#344eb2" : "#e8ebf1", color: canOpenDiff ? "#fff" : "#737d8e", cursor: canOpenDiff ? "pointer" : "not-allowed" }}><DiffCompareIcon />打开完整代码 Diff</button>{!canOpenDiff && <span role="status" style={{ ...badgeStyle, background: "#fff1d8", color: "#805416" }}>目标效果预览（当前步骤尚未生成补丁）</span>}</div></>}</div>
  </div><style>{`@media (max-width: 600px) { .before-after-panels { grid-template-columns: minmax(0, 1fr) !important; } }`}</style></div>;
}

function EvidenceCard({ label, summary, snippet, tests, note }) {
  return <section style={{ border: "1px solid #e0e5ef", borderRadius: 13, padding: 15, minWidth: 0 }}><strong>{label}</strong><p style={{ color: "#58647a" }}>{summary}</p><div style={{ fontSize: 12, color: "#6a7488", marginBottom: 6 }}>示意代码片段</div><pre style={{ overflowX: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", background: "#f5f7fb", padding: 11, borderRadius: 8 }}><code>{snippet}</code></pre><div style={{ display: "flex", alignItems: "center", gap: 7 }}><span style={badgeStyle}>预设验证记录</span><strong>{tests}</strong></div>{note && <p style={{ fontSize: 13, color: "#58647a" }}>{note}</p>}<small style={{ color: "#737d8e" }}>示意断言与预设验证回执说明，不代表本次运行的沙盒日志。</small></section>;
}
