// 음성 인식 "숨 고르기" 침묵 마감 로직 수동 점검 스크립트
//   node test/voice-silence-check.mjs
// 브라우저 없이 public/js/voice.js 를 최소 DOM·SpeechRecognition 대역과 함께 불러
//   - 문장 중간 0.5~2초 침묵으로는 끊기지 않는지
//   - 2.3초 조용하면 정상 종료 후 한 번만 전송되는지
//   - 자동 전송이 꺼져 있으면 침묵으로 끊지 않는지
//   - 브라우저가 말 도중 onend 를 불러도 이어 듣는지
// 를 실제 타이머로 확인한다.
import assert from "node:assert/strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    for (const name of names) this.set.add(name);
  }
  remove(...names) {
    for (const name of names) this.set.delete(name);
  }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : Boolean(force);
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.isConnected = true;
    this.parent = null;
    this._text = "";
    this.hidden = false;
    this.title = "";
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  appendChild(child) {
    if (child instanceof FakeNode) {
      child.parent = this;
      child.isConnected = true;
      this.children.push(child);
    }
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }
  dispatchEvent(event) {
    for (const handler of this.listeners.get(event?.type ?? "") ?? []) handler(event);
    return true;
  }
  click() {
    this.dispatchEvent({ type: "click", target: this });
  }
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value ?? "");
  }
  closest() {
    return this.form ?? null;
  }
  querySelector() {
    return null;
  }
}

class FakeTextArea extends FakeNode {
  constructor() {
    super("textarea");
    this.value = "";
  }
}

const textarea = new FakeTextArea();
const form = new FakeNode("form");
let submitCount = 0;
form.requestSubmit = () => {
  submitCount += 1;
};
textarea.form = form;

const body = new FakeNode("body");
const documentElement = new FakeNode("html");

const fakeDocument = {
  body,
  documentElement,
  visibilityState: "visible",
  getElementById: (id) => (id === "composer-textarea" ? textarea : null),
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (_ns, tag) => new FakeNode(tag),
  createTextNode: (text) => {
    const node = new FakeNode("#text");
    node.textContent = text;
    return node;
  },
  querySelector: () => null,
  addEventListener: () => {},
};

class FakeRecognition {
  constructor() {
    this.lang = "";
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.startCalls = 0;
    this.stopCalls = 0;
    this.abortCalls = 0;
    this.ended = false;
    engines.push(this);
  }
  start() {
    this.startCalls += 1;
    setTimeout(() => this.onstart?.({}), 0);
  }
  stop() {
    this.stopCalls += 1;
  }
  abort() {
    this.abortCalls += 1;
    this.end();
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    this.onend?.({});
  }
  emit(...pieces) {
    const results = pieces.map(([transcript, isFinal]) => {
      const alternative = { transcript, confidence: 0.9 };
      const result = [alternative];
      result.isFinal = isFinal;
      return result;
    });
    this.onresult?.({ results });
  }
}

const engines = [];

globalThis.Node = FakeNode;
globalThis.HTMLTextAreaElement = FakeTextArea;
globalThis.document = fakeDocument;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile Safari/537.36" },
});
globalThis.window = {
  setTimeout,
  clearTimeout,
  addEventListener: () => {},
  removeEventListener: () => {},
  isSecureContext: true,
  localStorage: undefined,
  SpeechRecognition: FakeRecognition,
};

const voice = await import(new URL("../public/js/voice.js", import.meta.url).href);

const results = [];
const check = (name, condition, detail = "") => {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const mic = voice.buildMicButton();
const lastEngine = () => engines.at(-1);
const clickMic = () => mic.dispatchEvent({ type: "click", target: mic });
const listening = () => mic.getAttribute("aria-pressed") === "true";

// 0) 모듈이 반영된 판본·상수를 싣고 있는지
const source = await (await import("node:fs/promises")).readFile(new URL("../public/js/voice.js", import.meta.url), "utf8");
check("continuous = true 로 설정됨", /engine\.continuous = true;/.test(source));
check("SILENCE_SEND_MS = 2300", /const SILENCE_SEND_MS = 2300;/.test(source));

voice.setVoiceMode(true);

// 1) 2초 침묵까지는 끊기지 않는다
clickMic();
await sleep(20);
let engine = lastEngine();
check("마이크를 열면 듣기 시작", listening());
check("continuous = true 로 시작", engine.continuous === true);

engine.emit(["오늘 회의는", true]);
await sleep(900);
engine.emit(["오늘 회의는 세 시에", true]);
await sleep(1500); // 마지막 발화에서 1.5초 — 아직 마감 전
check("1.5초 침묵에서는 끊기지 않음", engine.stopCalls === 0 && submitCount === 0);
check("듣는 중 유지", listening());

await sleep(1200); // 마지막 발화에서 2.7초
check("2.3초 침묵이면 정상 종료 요청", engine.stopCalls === 1, `stop=${engine.stopCalls}`);
check("종료 전에는 전송하지 않음", submitCount === 0);

engine.end();
await sleep(20);
check("onend 뒤 한 번 전송", submitCount === 1, `submit=${submitCount}`);
check("전송한 글이 입력창에 남음", textarea.value.includes("세 시에"), textarea.value);
check("전송 뒤 듣기 종료", !listening());

engine.end();
await sleep(10);
check("같은 세션에서 중복 전송 없음", submitCount === 1, `submit=${submitCount}`);

// 2) 브라우저가 말 도중 onend 를 불러도 반 토막 전송 대신 이어 듣는다
textarea.value = "";
clickMic();
await sleep(20);
engine = lastEngine();
engine.emit(["내일 아침에는", true]);
await sleep(200);
engine.end(); // 마지막 발화 0.2초 뒤 브라우저가 끊음
await sleep(20);
check("말 도중 끊기면 전송하지 않음", submitCount === 1, `submit=${submitCount}`);
check("말 도중 끊기면 이어 듣기", engines.length === 3 && listening(), `engines=${engines.length}`);
const resumed = lastEngine();
check("이어 듣기에서 continuous 유지", resumed.continuous === true);
resumed.emit(["아홉 시에", true]);
await sleep(2500);
check("이어 듣기에서도 2.3초 침묵에 마감", resumed.stopCalls === 1);
resumed.end();
await sleep(20);
check("이어 들은 문장을 한 번만 전송", submitCount === 2, `submit=${submitCount}`);
check("이어 들은 내용이 겹치지 않고 붙음", textarea.value.trim() === "내일 아침에는 아홉 시에", textarea.value);

// 3) 자동 전송이 꺼져 있으면 침묵으로 끊지 않는다
textarea.value = "";
voice.setAutoSend(false);
clickMic();
await sleep(20);
engine = lastEngine();
engine.emit(["자동 전송 꺼짐 상태", true]);
await sleep(3000);
check("자동 전송 꺼짐: 3초 침묵에도 계속 듣기", engine.stopCalls === 0 && listening());
voice.stopListening();
await sleep(20);
check("직접 멈추면 전송하지 않음", submitCount === 2, `submit=${submitCount}`);
check("직접 멈추면 듣기 종료", !listening());

// 4) 자동 전송이 켜져 있어도 오래 조용한 뒤 브라우저가 끊으면 기존처럼 전송
textarea.value = "";
voice.setAutoSend(true);
clickMic();
await sleep(20);
engine = lastEngine();
engine.emit(["브라우저가 스스로 끝낸 문장", true]);
await sleep(1200); // 침묵 1.2초 — 마감 전이지만 마지막 발화에서 충분히 지남
engine.end();
await sleep(20);
check("1초 넘게 지난 뒤 브라우저가 끝내면 전송", submitCount === 3, `submit=${submitCount}`);
check("그 경우 다시 듣지 않음", engines.length === 5, `engines=${engines.length}`);

// 5) 듣는 도중에 자동 전송을 끄면 대기 중이던 침묵 마감도 취소된다
textarea.value = "";
clickMic();
await sleep(20);
engine = lastEngine();
engine.emit(["도중에 자동 전송을 끈 문장", true]);
await sleep(300);
voice.setAutoSend(false);
await sleep(2500);
check("대기 중 자동 전송을 끄면 마감 취소", engine.stopCalls === 0 && listening());
check("그 경우 전송하지 않음", submitCount === 3, `submit=${submitCount}`);
voice.stopListening();
await sleep(20);

const failed = results.filter((result) => !result.ok);console.log(`\n${results.length - failed.length}/${results.length} 통과`);
if (failed.length) process.exitCode = 1;
