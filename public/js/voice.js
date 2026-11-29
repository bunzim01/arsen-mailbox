// 음성 대화 모드 — 브라우저 내장 Web Speech API(음성 인식·읽기)만 사용한다.
// - 서버 호출·API 비용 없음: SpeechRecognition 은 브라우저(Chrome·Edge·Safari)가 처리한다.
// - 읽기는 window.speechSynthesis(ko-KR), 받아쓰기는 SpeechRecognition(ko-KR).
// - 모드·자동 전송 설정은 이 기기에만 저장(localStorage)하고 서버로 보내지 않는다.

import { el, icon } from "./dom.js?v=2.5.14";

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

// 마이크가 "켜지는 중"인 채로 이만큼 지나면 원인을 알려 준다(인앱 브라우저는 조용히 막힌다).
const START_TIMEOUT_MS = 5000;

// 말이 끝난 뒤 이만큼(2.3초) 조용하면 한 문장으로 보고 마감한다.
// 0.5~2초 숨 고르기로는 끊기지 않고, 다 말했을 때만 전송된다.
const SILENCE_SEND_MS = 2300;
// 브라우저가 continuous 를 무시하고 말하는 도중에 onend 를 부르면,
// 마지막 발화에서 이만큼 안에 끊긴 경우에만 "아직 말하는 중"으로 보고 이어 듣는다.
const RESUME_AFTER_END_MS = 700;
// 브라우저가 자꾸 끊어도 이 횟수까지만 이어 듣는다(무한 재시작 방지).
const MAX_AUTO_RESUMES = 3;
// stop() 뒤 onend 가 오지 않는 경우를 대비한 안전장치 — 이만큼 지나면 마감·전송한다.
const CLOSE_GUARD_MS = 1500;

/** 지금 열린 브라우저가 어떤 환경인지 — 안내 문구를 원인별로 고르기 위해 */
function detectBrowserEnv() {
  const ua = navigator.userAgent || "";
  const ios =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
  const android = /Android/.test(ua);
  const inApp = [
    [/KAKAOTALK/i, "카카오톡"],
    [/NAVER\(inapp/i, "네이버 앱"],
    [/Instagram/i, "인스타그램"],
    [/FBAN|FBAV|FB_IAB/i, "페이스북 앱"],
    [/\bLine\//i, "라인 앱"],
    [/KAKAOSTORY|DaumApps/i, "다음 앱"],
    [/Twitter/i, "X 앱"],
  ].find(([pattern]) => pattern.test(ua));
  return {
    ios,
    android,
    inApp: inApp ? inApp[1] : "",
    safari: !android && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua),
    chrome: /Chrome\//i.test(ua) && !/CriOS|EdgiOS|OPiOS/i.test(ua),
  };
}

const ENV = detectBrowserEnv();

/** 인앱 브라우저·다른 브라우저처럼 "다른 곳에서 열어야" 해결되는 경우의 안내 */
function openElsewhereHint() {
  if (ENV.inApp) {
    return ENV.ios
      ? `${ENV.inApp} 안에서는 마이크를 쓸 수 없어요. 오른쪽 위 ⌄ 메뉴에서 'Safari로 열기'를 눌러 주세요.`
      : `${ENV.inApp} 안에서는 마이크를 쓸 수 없어요. 오른쪽 위 메뉴에서 '다른 브라우저로 열기'를 눌러 주세요.`;
  }
  if (ENV.ios && !ENV.safari) return "아이폰에서는 Safari에서만 마이크를 쓸 수 있어요. Safari로 열어 주세요.";
  if (ENV.android && !ENV.chrome) return "Android에서는 Chrome에서 마이크를 쓸 수 있어요. Chrome으로 열어 주세요.";
  if (window.isSecureContext === false) return "음성 인식은 https 주소에서만 쓸 수 있어요.";
  return "";
}

/** 음성 인식 자체가 없을 때(미지원 브라우저·인앱 브라우저) */
function unsupportedToast() {
  const hint = openElsewhereHint();
  if (hint) return hint;
  return ENV.ios
    ? "이 화면에서는 음성 인식을 지원하지 않아요. Safari에서 열어 주세요."
    : "이 브라우저는 음성 인식을 지원하지 않아요. Chrome 최신 버전에서 써 주세요.";
}

/** 마이크·음성 인식 권한이 거절됐을 때 */
function permissionToast() {
  const hint = openElsewhereHint();
  if (hint) return hint;
  if (ENV.ios) return "마이크와 음성 인식을 허용하지 않았어요. 설정 앱 › Safari › 마이크를 켜고 다시 눌러 주세요.";
  return "마이크 권한이 필요해요. 주소창 왼쪽 자물쇠에서 마이크를 '허용'으로 바꾸고 다시 눌러 주세요.";
}

/** "여는 중"에서 아무 반응 없이 멈췄을 때 */
function stalledToast() {
  const hint = openElsewhereHint();
  if (hint) return hint;
  if (ENV.ios) return "마이크가 열리지 않았어요. 설정 앱 › Safari › 마이크를 켜고 다시 눌러 주세요.";
  return "음성 인식이 시작되지 않았어요. 마이크 권한을 확인한 뒤 다시 눌러 주세요.";
}

const settings = {
  mode: readFlag(MODE_KEY, false),
  autoSend: readFlag(AUTO_SEND_KEY, true),
};

let listening = false;
let speaking = false;
let recognition = null;
let manualStop = false;
let starting = false;
let startTimer = 0;
let silenceTimer = 0;
let closeGuard = 0;

// iOS는 사용자 터치/클릭으로 시작한 읽기만 허용한다. 첫 터치에서 한 번 열어 두고,
// 그 전에 도착한 글은 잠시 모아 두었다가 그 터치 때 읽어 준다.
let speechPrimed = false;
let pendingSpeech = [];
let primeHintShown = false;
let cachedVoices = [];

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
  // 듣는 도중에 자동 전송을 끄면 대기 중이던 침묵 마감도 함께 취소한다.
  if (!settings.autoSend) clearSilenceTimer();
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

function clearStartTimer() {
  if (startTimer) {
    window.clearTimeout(startTimer);
    startTimer = 0;
  }
}

function clearSilenceTimer() {
  if (silenceTimer) {
    window.clearTimeout(silenceTimer);
    silenceTimer = 0;
  }
}

function clearCloseGuard() {
  if (closeGuard) {
    window.clearTimeout(closeGuard);
    closeGuard = 0;
  }
}

function refreshVoices() {
  try {
    cachedVoices = window.speechSynthesis?.getVoices?.() || [];
  } catch {
    cachedVoices = [];
  }
}

/** iOS에서 speechSynthesis는 사용자 동작 안에서만 열린다 — 첫 터치에 미리 열어 둔다. */
function primeSpeech() {
  if (speechPrimed || !("speechSynthesis" in window)) return;
  try {
    const warm = new SpeechSynthesisUtterance(" ");
    warm.lang = "ko-KR";
    warm.volume = 0;
    warm.rate = 1.4;
    window.speechSynthesis.speak(warm);
    speechPrimed = true;
  } catch {
    return;
  }
  refreshVoices();
  const queued = pendingSpeech;
  pendingSpeech = [];
  for (const text of queued) speakNow(text);
}

function primeOnFirstGesture() {
  if (!("speechSynthesis" in window)) return;
  const handler = () => primeSpeech();
  for (const type of ["pointerdown", "touchend", "keydown"]) {
    window.addEventListener(type, handler, { once: true, capture: true, passive: true });
  }
  window.addEventListener("load", refreshVoices, { once: true });
  window.speechSynthesis.addEventListener?.("voiceschanged", refreshVoices);
  window.speechSynthesis.onvoiceschanged = refreshVoices;
}

primeOnFirstGesture();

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
      onClick: () => {
        primeSpeech();
        if (!("speechSynthesis" in window)) {
          showToast("이 브라우저는 읽어 주기를 지원하지 않아요. 마이크만 쓸 수 있어요.");
        }
        toggleVoiceMode();
      },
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
    const next = listening ? "listening" : starting ? "starting" : speaking ? "speaking" : "idle";
    state.dataset.state = next === "starting" ? "listening" : next;
    stateText.textContent = next === "listening" ? "듣는 중" : next === "starting" ? "마이크 여는 중" : next === "speaking" ? "읽는 중" : "대기 중";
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
    button.setAttribute("aria-busy", String(starting));
    button.classList.toggle("is-listening", listening);
    button.classList.toggle("is-starting", starting);
    button.setAttribute("aria-label", listening ? "음성 인식 중지" : "음성으로 말하기");
    button.title = listening
      ? "듣는 중 · 눌러서 멈추기"
      : starting
        ? "마이크 여는 중"
        : settings.mode && settings.autoSend
          ? "음성으로 말하기 (말이 끝나면 자동 전송)"
          : "음성으로 말하기";
  });
  return button;
}

function startListening() {
  if (!RecognitionCtor) {
    showToast(unsupportedToast());
    return;
  }
  if (listening || starting) return;
  const ta = currentTextarea();
  if (!ta) return;
  // 읽는 도중에 말을 시작하면 읽기를 멈춰 마이크가 스피커 소리를 받아쓰지 않게 한다.
  stopSpeaking();
  primeSpeech();

  manualStop = false;
  starting = true;
  notify();

  clearSilenceTimer();
  clearCloseGuard();

  // 한 번의 "듣기" 전체(브라우저가 중간에 끊어 다시 이어 들은 것까지)에서 공유하는 상태.
  let heard = false; // 이번 듣기에서 한 마디라도 받아썼는지
  let lastSpeechAt = 0; // 마지막으로 결과가 들어온 시각
  let resumes = 0; // 브라우저가 말 도중 끊었을 때 이어 들은 횟수
  let silenceFired = false; // 침묵 타이머로 마감을 시작했는지
  let sent = false; // 이미 전송했는지(중복 전송 방지)

  /** 다 말한 것으로 보고 한 번만 전송한다. */
  const sendOnce = () => {
    if (sent || manualStop) return;
    if (!settings.mode || !settings.autoSend || !heard) return;
    const target = currentTextarea();
    const form = target?.closest("form");
    if (!form || typeof form.requestSubmit !== "function") return;
    sent = true;
    form.requestSubmit();
  };

  /** 말이 이어질 때마다 2.3초 침묵 타이머를 다시 건다. */
  const armSilenceTimer = () => {
    clearSilenceTimer();
    if (silenceFired) return;
    // 자동 전송이 꺼져 있으면 침묵으로 끊지 않고 사용자가 멈출 때까지 계속 듣는다.
    if (!(settings.mode && settings.autoSend)) return;
    silenceTimer = window.setTimeout(() => {
      silenceTimer = 0;
      if (silenceFired || manualStop) return;
      if (!(settings.mode && settings.autoSend)) return;
      const current = recognition;
      if (!current || !listening) return;
      silenceFired = true;
      // 정상 종료를 요청해 마지막 문장까지 받아쓴 뒤 onend 에서 한 번만 전송한다.
      try {
        current.stop();
      } catch {
        try {
          current.abort();
        } catch {
          /* 이미 끝난 인식 */
        }
      }
      // onend 가 오지 않는 브라우저를 위한 안전장치.
      closeGuard = window.setTimeout(() => {
        closeGuard = 0;
        if (recognition !== current || !listening) return;
        try {
          current.abort();
        } catch {
          /* 이미 끝난 인식 */
        }
        if (recognition === current) recognition = null;
        listening = false;
        starting = false;
        notify();
        sendOnce();
      }, CLOSE_GUARD_MS);
    }, SILENCE_SEND_MS);
  };

  const run = () => {
    let engine;
    try {
      engine = new RecognitionCtor();
    } catch {
      showToast(stalledToast());
      starting = false;
      listening = false;
      notify();
      return;
    }

    const value = currentTextarea()?.value ?? "";
    const base = value && !/\s$/.test(value) ? `${value} ` : value;
    let finalText = "";
    let interimText = "";

    engine.lang = "ko-KR";
    // 문장 중간에 잠깐 숨을 고르거나 머뭇거려도 브라우저가 인식을 끊지 않게 한다.
    engine.continuous = true;
    engine.interimResults = true;
    engine.maxAlternatives = 1;

    engine.onstart = () => {
      clearStartTimer();
      starting = false;
      listening = true;
      notify();
    };
    engine.onresult = (event) => {
      lastSpeechAt = Date.now();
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
      const next = `${base}${finalText}${interimText}`.trimStart();
      if (next.trim()) heard = true;
      target.value = next;
      syncComposer(target);
      // 아직 말하는 중 — 마감 타이머를 계속 미룬다.
      armSilenceTimer();
    };
    engine.onerror = (event) => {
      clearStartTimer();
      clearSilenceTimer();
      clearCloseGuard();
      starting = false;
      listening = false;
      if (recognition === engine) recognition = null;
      const reason = event?.error || "";
      if (reason === "aborted") {
        notify();
        return;
      }
      if (reason === "not-allowed" || reason === "service-not-allowed") {
        showToast(permissionToast());
      } else if (reason === "no-speech") {
        showToast("말소리가 들리지 않았어요. 마이크를 눌러 다시 말해 주세요.");
      } else if (reason === "audio-capture") {
        showToast(ENV.inApp ? stalledToast() : "마이크를 찾지 못했어요. 기기 마이크 연결을 확인해 주세요.");
      } else if (reason === "network") {
        showToast("음성 인식 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
      } else {
        showToast(stalledToast());
      }
      notify();
    };
    engine.onend = () => {
      clearStartTimer();
      clearSilenceTimer();
      clearCloseGuard();
      starting = false;
      listening = false;
      if (recognition === engine) recognition = null;
      // Android Chrome 등이 continuous 를 무시하고 말하는 도중에 끊은 경우:
      // 침묵 마감 전이고 마지막 발화 직후라면 반 토막으로 보내지 않고 이어 듣는다.
      const cutShort =
        !manualStop &&
        !silenceFired &&
        heard &&
        Date.now() - lastSpeechAt < RESUME_AFTER_END_MS &&
        resumes < MAX_AUTO_RESUMES;
      if (cutShort) {
        resumes += 1;
        starting = true;
        notify();
        run();
        return;
      }
      notify();
      sendOnce();
    };

    recognition = engine;
    try {
      engine.start();
    } catch {
      clearStartTimer();
      clearSilenceTimer();
      clearCloseGuard();
      starting = false;
      if (recognition === engine) recognition = null;
      listening = false;
      notify();
      showToast(stalledToast());
      return;
    }

    // 인앱 브라우저는 마이크를 조용히 막아 두기도 한다: 시작도 오류도 없으면 원인을 알려 준다.
    clearStartTimer();
    startTimer = window.setTimeout(() => {
      startTimer = 0;
      if (listening || recognition !== engine) return;
      try {
        engine.abort();
      } catch {
        /* 이미 끝난 인식 */
      }
      if (recognition === engine) recognition = null;
      starting = false;
      notify();
      showToast(stalledToast());
    }, START_TIMEOUT_MS);
  };

  run();
}

export function stopListening() {
  clearStartTimer();
  clearSilenceTimer();
  clearCloseGuard();
  if (!recognition) {
    if (listening || starting) {
      listening = false;
      starting = false;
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
  // iOS는 voiceschanged 전에 빈 목록을 줄 수 있다 — 미리 받아 둔 목록으로 보충한다.
  if (!voices.length) voices = cachedVoices;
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

function speakNow(text) {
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

/** 읽기 요청 — iOS는 터치 없이 시작한 읽기를 막으므로, 첫 터치 전이면 모아 둔다. */
function speak(text) {
  if (!("speechSynthesis" in window) || !text) return;
  if (!speechPrimed) {
    pendingSpeech.push(text);
    if (pendingSpeech.length > 5) pendingSpeech.shift();
    if (!primeHintShown) {
      primeHintShown = true;
      showToast("새 글을 읽어 드릴 수 있게 화면을 한 번 눌러 주세요.");
    }
    return;
  }
  speakNow(text);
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
  if (document.visibilityState !== "visible") return;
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
