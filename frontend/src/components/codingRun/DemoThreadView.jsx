import React, { useEffect, useRef, useState } from "react";
import BeforeAfterModal from "./BeforeAfterModal";
import { TraceWaterfallPanel } from "./TraceWaterfallPanel";
import { UnifiedDiffView } from "./UnifiedDiffView";

const labels = { explore: "探索", plan: "计划", coding: "修改", verify: "验证", repair: "修复", followup: "追问", delivery: "交付", done: "完成" };
const fileList = (snapshot) => snapshot?.run?.changedFiles || snapshot?.run?.patchSummary?.changedFiles || [];
const formatClock = (seconds) => `00:${String(Math.max(0, Math.floor(Number(seconds) || 0))).padStart(2, "0")}`;

export default function DemoThreadView({ scenario, snapshot, playback, onExit, onSelectScenario, groupActions }) {
  const [modalOpen, setModalOpen] = useState(false);
  const [diffDrawerOpen, setDiffDrawerOpen] = useState(false);
  const [diffSelectedPath, setDiffSelectedPath] = useState("");
  const [traceOpen, setTraceOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const diffCloseButtonRef = useRef(null);
  const moreMenuRef = useRef(null);
  const scrollRef = useRef(null);
  useEffect(() => { setModalOpen(false); setDiffDrawerOpen(false); setDiffSelectedPath(""); setTraceOpen(false); setMoreOpen(false); }, [scenario?.id]);
  useEffect(() => {
    if (playback.status === "playing" && snapshot?.stepIndex > 0) {
      scrollRef.current?.scrollTo?.({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [snapshot?.stepIndex, playback.status]);
  useEffect(() => {
    if (!moreOpen) return undefined;
    const onPointerDown = (event) => { if (!moreMenuRef.current?.contains(event.target)) setMoreOpen(false); };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        if (modalOpen) return;
        event.preventDefault(); event.stopPropagation(); setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown, true); };
  }, [moreOpen, modalOpen]);
  if (!scenario || !snapshot) return null;
  const phase = snapshot.currentStep?.phase || "explore";
  const progress = Math.min(4, Math.max(1, Number(snapshot.run.progressStage) || 1));
  const blocks = snapshot.blocks;
  const changedFiles = fileList(snapshot);
  const openDiff = () => { setDiffDrawerOpen(true); setDiffSelectedPath((path) => path || changedFiles[0] || ""); requestAnimationFrame(() => diffCloseButtonRef.current?.focus()); };
  const showBeforeAfter = () => { setMoreOpen(false); playback.pause(); setModalOpen(true); };
  const replayDemo = () => { setModalOpen(false); setDiffDrawerOpen(false); setDiffSelectedPath(""); setTraceOpen(false); setMoreOpen(false); playback.replay({ autoplay: true }); };
  const completed = snapshot.stepIndex === snapshot.totalSteps - 1;
  const isGate = (block) => block.isCurrent && block.stepIndex === snapshot.stepIndex && Boolean(scenario.steps[block.stepIndex]?.requiresGate) && ["playing", "waiting_gate", "paused"].includes(playback.status);
  const gateAction = (block) => block.kind === "plan" ? ["批准并执行（演示）", () => playback.advanceGate()] : block.kind === "delivery" ? ["批准提交（演示）", () => playback.advanceGate()] : block.kind === "followup" ? ["发送追问（演示）", () => playback.advanceGate()] : null;
  const runMenuAction = (action) => { setMoreOpen(false); action(); };
  return <div className={`demo-thread-shell${diffDrawerOpen ? " demo-thread-shell--diff" : ""}`}>
    <section className="demo-thread" aria-label="离线演示线程">
      <div className="demo-control-bar">
        <strong className="demo-offline-badge">预设演示 · 离线回放</strong><span className="demo-step-count">步骤 {snapshot.stepIndex + 1} / {snapshot.totalSteps} · {formatClock(snapshot.elapsedSec)} / {formatClock(snapshot.totalDurationSec)}</span>
        <div className="demo-control-buttons"><button type="button" onClick={playback.prev}>上一步</button><button type="button" onClick={playback.status === "completed" ? replayDemo : playback.togglePlay}>{playback.status === "completed" ? "重播" : playback.status === "playing" ? "暂停" : "继续"}</button><button type="button" onClick={playback.next}>下一步</button></div>
        <button type="button" className="demo-showcase-button" onClick={showBeforeAfter}>展示修改前后</button>
        <div className="demo-more-wrap" ref={moreMenuRef}><button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>更多</button>{moreOpen && <div className="demo-more-menu"><button type="button" onClick={() => runMenuAction(showBeforeAfter)}>展示修改前后</button><button type="button" onClick={() => runMenuAction(() => playback.setSpeed(playback.speed === 1 ? 2 : 1))}>速度 {playback.speed}x / {playback.speed === 1 ? "2x" : "1x"}</button><button type="button" onClick={() => runMenuAction(playback.skipToEnd)}>跳至完成</button><button type="button" onClick={() => runMenuAction(replayDemo)}>重播</button><button type="button" onClick={() => runMenuAction(onExit)}>退出演示</button></div>}</div>
      </div>
      <nav className="demo-video-timeline" aria-label="录像时间线">
        <div className="demo-video-timeline-header"><span className={`demo-play-status demo-play-status--${playback.status}`}><i aria-hidden="true" />{playback.status === "playing" ? "正在回放录像" : playback.status === "completed" ? "回放完成" : "已暂停"}</span><strong>{formatClock(snapshot.elapsedSec)} / {formatClock(snapshot.totalDurationSec)}</strong><span>{snapshot.totalDurationSec ? Math.round((snapshot.elapsedSec / snapshot.totalDurationSec) * 100) : 0}%</span></div>
        <div className="demo-video-progress" role="progressbar" aria-label="录像播放进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={snapshot.totalDurationSec ? Math.round((snapshot.elapsedSec / snapshot.totalDurationSec) * 100) : 0}><span style={{ width: `${snapshot.totalDurationSec ? Math.min(100, (snapshot.elapsedSec / snapshot.totalDurationSec) * 100) : 0}%` }} /></div>
        <ol className="demo-video-nodes">{snapshot.timelineNodes.map((node) => <li key={node.id}><button type="button" className={`${node.reached ? "is-reached " : ""}${node.active ? "is-active" : ""}`} aria-current={node.active ? "step" : undefined} aria-label={`${node.label} ${formatClock(node.elapsedSec)}`} onClick={() => playback.seek(node.index)}><span>{node.label}</span><small>{formatClock(node.elapsedSec)}</small></button></li>)}</ol>
      </nav>
      <header className="demo-thread-header"><div><h1>{scenario.title}</h1><p>patchboard · demo-preset <span className="demo-status-pill">{snapshot.run.status}</span></p></div><div className="demo-header-actions"><button type="button" onClick={() => { playback.pause(); setTraceOpen((v) => !v); }}>耗时与追踪</button><button type="button" aria-expanded={diffDrawerOpen} onClick={() => { playback.pause(); setDiffDrawerOpen((v) => !v); }}>查看变更</button></div></header>
      <ol className="demo-progress" aria-label="任务进度">{["探索", "计划", "修改", "验证"].map((label, index) => <li className={index + 1 < progress ? "complete" : index + 1 === progress ? "current" : ""} key={label}><span>{index + 1}</span>{label}</li>)}</ol>
      <div className="demo-thread-scroll" ref={scrollRef}><div className="demo-thread-content">
        {snapshot.judgeNote && <section className="judge-note-card"><header><strong>评委讲解</strong><span>{labels[phase] || phase}</span><b>{snapshot.judgeNote.headline}</b></header><p>{snapshot.judgeNote.summary}</p><details><summary>查看底层机制与工程亮点</summary><dl><dt>机制</dt><dd>{snapshot.judgeNote.mechanism}</dd><dt>模块</dt><dd>{snapshot.judgeNote.moduleRef}</dd><dt>亮点</dt><dd>{snapshot.judgeNote.highlight}</dd></dl></details></section>}
        {blocks.map((block) => <section className={`demo-transcript-block demo-transcript-${block.kind}`} key={block.id}><header>{labels[block.kind] || block.kind}</header>{block.events?.map((event, i) => event.type === "user.message" ? <p className="demo-bubble demo-user-bubble" key={`${event.seq}-${i}`}>{event.payload.text}</p> : null)}{block.plan && <div className="demo-plan"><strong>{block.plan.summary}</strong><ol>{(block.plan.steps || []).map((step) => <li key={step}>{step}</li>)}</ol><p>涉及文件：{(block.plan.candidateFiles || []).join(" · ")}</p></div>}{block.followupInstruction && <p className="demo-bubble demo-user-bubble">{block.followupInstruction}</p>}{groupActions(block.events || []).map((group, index) => <details className="demo-action-pill" key={`${group.type}-${group.events[0]?.seq || index}`}><summary>{group.summary}</summary><ul>{group.events.map((event) => <li key={event.seq}>{event.payload?.tool || event.type}{event.payload?.relativePath ? ` · ${event.payload.relativePath}` : ""}</li>)}</ul></details>)}{isGate(block) && gateAction(block) && <><button className="demo-gate-button" type="button" onClick={gateAction(block)[1]}>{gateAction(block)[0]}</button>{playback.status === "playing" && <span className="demo-auto-gate-hint">录像自动推进中…（点暂停可停留讲解）</span>}</>}</section>)}
        {completed && <section className="demo-completion-card"><h2>演示结果：{snapshot.run.status === "committed" ? "模拟提交完成" : snapshot.run.status === "verified" ? "验证完成" : "交付审批待处理"}</h2><p>{snapshot.judgeNote?.summary}</p><strong>变更文件</strong><ul>{changedFiles.map((file) => <li key={file}>{file}</li>)}</ul><div><button type="button" onClick={showBeforeAfter}>展示修改前后</button><button type="button" onClick={openDiff}>查看完整 Diff</button></div></section>}
      </div></div>
      {traceOpen && <section className="demo-trace-panel"><TraceWaterfallPanel run={snapshot.run} /></section>}
      <BeforeAfterModal open={modalOpen} scenario={scenario} snapshot={snapshot} onClose={() => setModalOpen(false)} onOpenFullDiff={() => { setModalOpen(false); setDiffDrawerOpen(true); setDiffSelectedPath(changedFiles[0] || ""); requestAnimationFrame(() => diffCloseButtonRef.current?.focus()); }} />
    </section>
    {diffDrawerOpen && <aside className="codex-diff-drawer demo-diff-drawer" aria-label="代码变更审阅"><header className="codex-diff-drawer-header"><div><h2>代码变更</h2></div><button ref={diffCloseButtonRef} type="button" className="codex-drawer-close" aria-label="关闭代码变更抽屉" onClick={() => setDiffDrawerOpen(false)}>关闭</button></header><div className="codex-diff-drawer-body"><UnifiedDiffView patchText={snapshot.patchText} changedFiles={changedFiles} additions={snapshot.run.additions} deletions={snapshot.run.deletions} selectedPath={diffSelectedPath} onSelectPath={setDiffSelectedPath} /></div></aside>}
  </div>;
}
