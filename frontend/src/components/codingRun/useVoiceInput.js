import React, { useCallback, useEffect, useRef, useState } from "react";
import { MicIcon } from "./StudioIcons";

const unsupportedHint = "当前浏览器暂不支持语音输入，建议使用 Chrome 或 Edge";

export function useVoiceInput({ lang = "zh-CN", onTranscript } = {}) {
  const recognitionRef = useRef(null);
  const activeSessionIdRef = useRef(0);
  const transcriptRef = useRef(onTranscript);
  const [listening, setListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [error, setError] = useState("");
  const [supported, setSupported] = useState(false);

  useEffect(() => { transcriptRef.current = onTranscript; }, [onTranscript]);
  useEffect(() => {
    try {
      setSupported(typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition));
    } catch { setSupported(false); }
  }, []);

  const abortSession = useCallback(() => {
    const recognition = recognitionRef.current;
    activeSessionIdRef.current += 1;
    recognitionRef.current = null;
    setListening(false);
    setInterimText("");
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    try {
      if (typeof recognition.abort === "function") recognition.abort();
      else if (typeof recognition.stop === "function") recognition.stop();
    } catch {
      try { recognition.stop?.(); } catch { /* browser already ended */ }
    }
  }, []);
  const abort = abortSession;
  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) { setListening(false); setInterimText(""); return; }
    setListening(false);
    try { recognition.stop?.(); } catch { abortSession(); }
  }, [abortSession]);

  const start = useCallback(() => {
    if (recognitionRef.current) { abortSession(); }
    let Recognition;
    try { Recognition = typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition); } catch { Recognition = null; }
    if (!Recognition) { setSupported(false); setError(unsupportedHint); return; }
    setError("");
    setInterimText("");
    let recognition;
    try {
      const sessionId = activeSessionIdRef.current + 1;
      activeSessionIdRef.current = sessionId;
      recognition = new Recognition();
      recognition.lang = lang;
      recognition.interimResults = true;
      recognition.continuous = false;
      recognition.onresult = (event) => {
        if (activeSessionIdRef.current !== sessionId || recognitionRef.current !== recognition) return;
        let interim = "";
        let finalized = "";
        for (let index = event.resultIndex || 0; index < event.results.length; index += 1) {
          const result = event.results[index];
          const transcript = result?.[0]?.transcript || "";
          if (result?.isFinal) finalized += transcript;
          else interim += transcript;
        }
        setInterimText(interim);
        if (finalized) transcriptRef.current?.(finalized);
      };
      recognition.onerror = (event) => {
        if (activeSessionIdRef.current !== sessionId || recognitionRef.current !== recognition) return;
        const code = event?.error;
        setError(code === "not-allowed" || code === "service-not-allowed"
          ? "未获取麦克风权限，请在浏览器地址栏允许麦克风访问"
          : code === "no-speech" ? "未检测到语音输入，请重试" : "语音输入暂时不可用，请重试");
      };
      recognition.onend = () => {
        if (activeSessionIdRef.current !== sessionId || recognitionRef.current !== recognition) return;
        recognitionRef.current = null;
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        setListening(false);
        setInterimText("");
      };
      recognitionRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      if (recognitionRef.current === recognition) recognitionRef.current = null;
      setListening(false);
      setError("语音输入暂时不可用，请重试");
    }
  }, [abortSession, lang]);

  const toggle = useCallback(() => listening ? stop() : start(), [listening, start, stop]);
  useEffect(() => () => {
    const recognition = recognitionRef.current;
    activeSessionIdRef.current += 1;
    recognitionRef.current = null;
    setListening(false);
    setInterimText("");
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        if (typeof recognition.abort === "function") recognition.abort();
        else if (typeof recognition.stop === "function") recognition.stop();
      } catch { try { recognition.stop?.(); } catch { /* already ended */ } }
    }
  }, []);
  return { listening, interimText, error, supported, start, stop, abort, toggle, clearError: () => setError("") };
}

export function VoiceInputButton({ voice, className = "" }) {
  const wave = (className = "") => React.createElement("span", { className: `voice-wave ${className}`.trim(), "aria-hidden": "true" }, [0, 1, 2].map((key) => React.createElement("i", { key })));
  return React.createElement("span", { className: `voice-control${voice.listening ? " is-listening" : ""} ${className}`.trim() },
    voice.listening && React.createElement("span", { className: "voice-feedback", "aria-live": "polite" }, wave(), React.createElement("span", null, `正在聆听${voice.interimText ? ` · ${voice.interimText}` : "…"}`)),
    React.createElement("button", { className: "voice-input-button", type: "button", "aria-label": voice.listening ? "停止语音输入" : "语音输入", "aria-pressed": voice.listening, title: voice.listening ? "停止语音输入" : "语音输入", onClick: voice.toggle },
      React.createElement(MicIcon), voice.listening && wave("voice-wave--button")));
}
