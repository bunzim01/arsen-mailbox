// 음성 대화 모드 — 브라우저 내장 Web Speech API(음성 인식·읽기)만 사용한다.
// - 서버 호출·API 비용 없음: SpeechRecognition 은 브라우저(Chrome·Edge·Safari)가 처리한다.
// - 읽기는 window.speechSynthesis(ko-KR), 받아쓰기는 SpeechRecognition(ko-KR).
// - 모드·자동 전송 설정은 이 기기에만 저장(localStorage)하고 서버로 보내지 않는다.

import { el, icon } from "./dom.js?v=2.5.0";

const MODE_KEY = "arsen.voiceMode.v1";
const AUTO_SEND_KEY = "arsen.voiceAutoSend.v1";
const MAX_SPEECH_CHARS = 600;
const MAX_SPOKEN_KEYS = 300;
const TOAST_MS = 5000;

const RecognitionCtor = (() => {
  try {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  } catch {
    return null;
  }
})();

const settings = {
  mode: readFlag(MODE_KEY, false),
  autoSend: readFlag(AUTO_SEND_KEY, true),
};

let listening = false;
let speaking = false;
let recognition = null;
let manualStop = false;
let starting = false;

const listeners = new Set();
const spokenKeys = new Set();
const spokenOrder = [];

function readFlag(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    /* 저장소를 쓸 수 없으면 기본값으로 동작한다 */
  }
  return fallback;
}

function writeFlag(key, on) {
  try {
    window.localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* 저장소를 쓸 수 없어도 이번 화면에서는 동작한다 */
  }
}

function notify() {
  for (const listener of [...listeners]) listener();
}

/** 노드가 화면에서 사라지면 스스로 구독을 해제한다(전체 재렌더 뒤 누수 방지) */
function subscribe(node, update) {
  let primed = false;
  const listener = () => {
    if (primed && !node.isConnected) {
      listeners.delete(listener);
      return;
    }
    primed = true;
    update();
  };
  listeners.add(listener);
  update();
  primed = true;
  return listener;
}

export function isVoiceMode() {
  return settings.mode;
}

export function isAutoSendOn() {
  return settings.autoSend;
}

export function setAutoSend(on) {
  settings.autoSend = Boolean(on);
  writeFlag(AUTO_SEND_KEY, settings.autoSend);
  notify();
}

export function setVoiceMode(on) {
  const next = Boolean(on);
  if (settings.mode === next) return;
  settings.mode = next;
  writeFlag(MODE_KEY, next);
  if (!next) {
    stopListening();
    stopSpeaking();
  }
  notify();
}

export function toggleVoiceMode() {
  setVoiceMode(!settings.mode);
}

/** 방을 떠나거나 키가 폐기될 때: 읽기·듣기를 모두 멈춘다(설정은 유지) */
export function stopVoiceSession() {
  stopListening();
  stopSpeaking();
}

function currentTextarea() {
  const box = document.getElementById("composer-textarea");
  return box instanceof HTMLTextAreaElement ? box : null;
}

function syncComposer(ta) {
  if (!ta) return;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

/** 음성 인식이 없을 때도 화면이 깨지지 않도록 안내만 띄운다 */
export function showToast(text) {
  let host = document.getElementById("voice-toast-host");
  if (!host) {
    host = el("div", { id: "voice-toast-host", className: "voice-toast-host", role: "status", "aria-live": "polite" });
    document.body.appendChild(host);
  }
  const toast = el("div", { className: "voice-toast", text });
  host.appendChild(toast);
  window.setTimeout(() => toast.classList.add("is-out"), TOAST_MS);
  window.setTimeout(() => toast.remove(), TOAST_MS + 500);
}

export function buildVoiceToggleButton() {
  const button = el(
    "button",
    {
      type: "button",
      className: "icon-btn voice-toggle",
      "aria-label": "음성 대화 모드",
      "aria-pressed": "false",
      title: "음성 대화 모드 켜기",
      onClick: () => toggleVoiceMode(),
    },
    icon("voice"),
    el("span", { className: "voice-toggle-label", text: "음성" }),
  );
  subscribe(button, () => {
    const on = settings.mode;
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("is-on", on);
    button.title = on ? "음성 대화 모드 끄기" : "음성 대화 모드 켜기";
  });
  return button;
}

/** 입력창 위 상태 바: 대기 중 / 듣는 중 / 읽는 중 · 자동 전송 · 읽기 중지 */
export function buildVoiceStatusBar() {
  const stateText = el("span", { className: "voice-state-text", text: "대기 중" });
  const state = el(
    "span",
    { className: "voice-state", dataset: { state: "idle" } },
    el("span", { className: "voice-dot", "aria-hidden": "true" }),
    stateText,
  );
  state.setAttribute("role", "status");
  state.setAttribute("aria-live", "polite");

  const autoCheck = el("input", {
    type: "checkbox",
    className: "voice-auto-check",
    "aria-label": "말이 끝나면 자동 전송",
  });
  autoCheck.addEventListener("change", () => setAutoSend(autoCheck.checked));
  const autoLabel = el("label", { className: "voice-auto" }, autoCheck, el("span", { text: "자동 전송" }));

  const stopButton = el(
    "button",
    {
      type: "button",
      className: "voice-stop",
      "aria-label": "읽기 중지",
      onClick: () => stopSpeaking(),
    },
    icon("stop", "icon-sm"),
    el("span", { text: "읽기 중지" }),
  );

  const bar = el(
    "div",
    { className: "voice-bar", hidden: true },
    state,
    el("div", { className: "voice-bar-actions" }, autoLabel, stopButton),
  );

  subscribe(bar, () => {
    bar.hidden = !settings.mode;
    const next = listening ? "listening" : speaking ? "speaking" : "idle";
    state.dataset.state = next;
    stateText.textContent = next === "listening" ? "듣는 중" : next === "speaking" ? "읽는 중" : "대기 중";
    if (autoCheck.checked !== settings.autoSend) autoCheck.checked = settings.autoSend;
    stopButton.hidden = !speaking;
  });
  return bar;
}

export function buildMicButton() {
  const button = el(
    "button",
    {
      type: "button",
      className: "icon-btn voice-mic",
      "aria-label": "음성으로 말하기",
      "aria-pressed": "false",
      title: "음성으로 말하기",
    },
    icon("mic"),
  );
  button.addEventListener("click", () => {
    if (listening) stopListening();
    else startListening();
  });
  subscribe(button, () => {
    button.setAttribute("aria-pressed", String(listening));
    button.classList.toggle("is-listening", listening);
    button.setAttribute("aria-label", listening ? "음성 인식 중지" : "음성으로 말하기");
    button.title = listening
      ? "듣는 중 · 눌러서 멈추기"
      : settings.mode && settings.autoSend
        ? "음성으로 말하기 (말이 끝나면 자동 전송)"
        : "음성으로 말하기";
  });
  return button;
}

function startListening() {
  if (!RecognitionCtor) {
    showToast("이 브라우저는 음성 인식을 지원하지 않아요. Chrome·Safari 최신 버전에서 써 주세요.");
    return;
  }
  if (listening || starting) return;
  const ta = currentTextarea();
  if (!ta) return;
  // 읽는 도중에 말을 시작하면 읽기를 멈춰 마이크가 스피커 소리를 받아쓰지 않게 한다.
  stopSpeaking();

  let engine;
  try {
    engine = new RecognitionCtor();
  } catch {
    showToast("음성 인식을 시작하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
    return;
  }

  const base = ta.value && !/\s$/.test(ta.value) ? `${ta.value} ` : ta.value;
  let finalText = "";
  let interimText = "";
  manualStop = false;
  starting = true;

  engine.lang = "ko-KR";
  engine.continuous = false;
  engine.interimResults = true;
  engine.maxAlternatives = 1;

  engine.onstart = () => {
    starting = false;
    listening = true;
    notify();
  };
  engine.onresult = (event) => {
    finalText = "";
    interimText = "";
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i];
      const piece = result?.[0]?.transcript ?? "";
      if (result.isFinal) finalText += piece;
      else interimText += piece;
    }
    const target = currentTextarea();
    if (!target) return;
    target.value = `${base}${finalText}${interimText}`.trimStart();
    syncComposer(target);
  };
  engine.onerror = (event) => {
    starting = false;
    listening = false;
    const reason = event?.error || "";
    if (reason === "aborted") return;
    if (reason === "not-allowed" || reason === "service-not-allowed") {
      showToast("마이크 권한이 필요해요. 주소창 옆 자물쇠에서 마이크를 허용한 뒤 다시 눌러 주세요.");
    } else if (reason === "no-speech") {
      showToast("말소리가 들리지 않았어요. 마이크를 눌러 다시 말해 주세요.");
    } else if (reason === "audio-capture") {
      showToast("마이크를 찾지 못했어요. 기기 마이크 연결을 확인해 주세요.");
    } else if (reason === "network") {
      showToast("음성 인식 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
    }
  };
  engine.onend = () => {
    starting = false;
    listening = false;
    const shouldSend = settings.mode && settings.autoSend && !manualStop && finalText.trim().length > 0;
    notify();
    if (shouldSend) {
      const target = currentTextarea();
      const form = target?.closest("form");
      if (form && typeof form.requestSubmit === "function") form.requestSubmit();
    }
  };

  recognition = engine;
  try {
    engine.start();
  } catch {
    starting = false;
    recognition = null;
    listening = false;
    notify();
    showToast("음성 인식을 시작하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
  }
}

export function stopListening() {
  if (!recognition) {
    if (listening) {
      listening = false;
      notify();
    }
    return;
  }
  manualStop = true;
  try {
    recognition.stop();
  } catch {
    try {
      recognition.abort();
    } catch {
      /* 이미 끝난 인식 */
    }
  }
  recognition = null;
  starting = false;
  listening = false;
  notify();
}

function pickKoreanVoice(synth) {
  let voices = [];
  try {
    voices = synth.getVoices() || [];
  } catch {
    voices = [];
  }
  if (!voices.length) return null;
  return (
    voices.find((v) => /^ko[-_]KR$/i.test(v.lang || "")) ||
    voices.find((v) => /^ko([-_]|$)/i.test(v.lang || "")) ||
    null
  );
}

/** 읽기용 정리: 코드 블록·URL·마크다운 기호를 말로 읽기 좋게 바꾼다 */
export function toSpeechText(raw) {
  let text = String(raw ?? "");
  if (!text) return "";
  text = text.replace(/```[\s\S]*?```/g, " 코드 블록 ");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " 이미지 ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/https?:\/\/\S+/g, " 링크 ");
  text = text.replace(/^[ \t]*#{1,6}[ \t]*/gm, "");
  text = text.replace(/^[ \t]*[-•·][ \t]+/gm, "");
  text = text.replace(/[*_~>|#]+/g, " ");
  text = text.replace(/[ \t]+/g, " ");
  text = text.replace(/\s*\n\s*/g, " ");
  text = text.trim();
  if (!text) return "";
  const chars = [...text];
  if (chars.length > MAX_SPEECH_CHARS) {
    return `${chars.slice(0, MAX_SPEECH_CHARS).join("").trimEnd()} … 이하 생략`;
  }
  return text;
}

function rememberSpoken(key) {
  if (spokenKeys.has(key)) return false;
  spokenKeys.add(key);
  spokenOrder.push(key);
  while (spokenOrder.length > MAX_SPOKEN_KEYS) {
    spokenKeys.delete(spokenOrder.shift());
  }
  return true;
}

function refreshSpeaking() {
  const synth = window.speechSynthesis;
  speaking = Boolean(synth && (synth.speaking || synth.pending));
  notify();
}

function speak(text) {
  const synth = window.speechSynthesis;
  if (!synth || !text) return;
  let utterance;
  try {
    utterance = new SpeechSynthesisUtterance(text);
  } catch {
    return;
  }
  utterance.lang = "ko-KR";
  const voice = pickKoreanVoice(synth);
  if (voice) utterance.voice = voice;
  utterance.rate = 1.02;
  utterance.pitch = 1;
  utterance.onstart = () => {
    speaking = true;
    notify();
  };
  utterance.onend = refreshSpeaking;
  utterance.onerror = refreshSpeaking;
  try {
    synth.speak(utterance);
  } catch {
    return;
  }
  speaking = true;
  notify();
}

export function stopSpeaking() {
  try {
    window.speechSynthesis?.cancel();
  } catch {
    /* 이미 멈춘 상태 */
  }
  speaking = false;
  notify();
}

/**
 * 새로 도착한 글만 읽어 준다.
 * - 내가 쓴 글·내가 대신 올린 글(relay)은 app.js 가 isOwn 으로 걸러 낸다.
 * - 같은 글을 두 번 읽지 않도록 방+글 번호로 기억한다.
 */
export function announceNewMessages(roomId, messages, { isOwn = null } = {}) {
  if (!settings.mode || !("speechSynthesis" in window)) return;
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (!message || !message.text) continue;
    if (message.relayed_for) continue;
    if (isOwn && isOwn(message)) continue;
    const key = `${roomId}:${message.id}`;
    if (spokenKeys.has(key)) continue;
    const body = toSpeechText(message.text);
    if (!body) continue;
    if (!rememberSpoken(key)) continue;
    const name = String(message.sender || "").trim();
    const prefix = !name
      ? ""
      : message.sender_kind === "assistant"
        ? `${name} 답변입니다. `
        : `${name} 님의 글입니다. `;
    speak(`${prefix}${body}`);
  }
}
