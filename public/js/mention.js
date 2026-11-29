// 대화 입력창 @멘션 자동완성
// - 입력창의 `@` 뒤에 이어 친 글자로 방 참가자를 걸러 고른다.
// - 첫 항목은 `@모두`(방의 모든 참가자), 그 아래는 지금 방의 참가자(본인 제외).
// - 모바일 가상 키보드 포커스를 뺏지 않도록 pointerdown을 막고 그 자리에서 고른다.
import { buildAvatar, el, icon } from "./dom.js?v=2.5.14";
import { kindMeta } from "./constants.js?v=2.5.14";
import { participantRoleLabel } from "./participant-avatar.js?v=2.5.14";

const ALL_ID = "__mention_all__";
// `@` 앞은 문장 시작이나 공백·괄호·따옴표여야 한다(메일 주소 가운데 @는 무시).
const TRIGGER = /(?:^|[\s([{<'"“”‘’「『])@([^\s@]{0,24})$/;
const NAV_KEYS = new Set(["ArrowDown", "ArrowUp", "Enter", "Escape", "Tab"]);

const normalize = (value) => String(value ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/** 캐럿 바로 앞의 `@검색어` 구간을 찾는다. 없으면 null */
export function mentionQueryAt(value, caret) {
  const pos = Number.isSafeInteger(caret) ? caret : value.length;
  const found = TRIGGER.exec(value.slice(0, pos));
  if (!found) return null;
  const query = found[1];
  return { start: pos - query.length - 1, query };
}

/** 검색어에 맞는 정도. -1이면 목록에서 뺀다. */
function rank(item, query) {
  if (!query) return 0;
  const name = normalize(item.name);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  if (item.extra.some((text) => normalize(text).includes(query))) return 2;
  return -1;
}

/**
 * 입력창 하나에 붙는 멘션 선택 팝업을 만든다.
 * @param {HTMLTextAreaElement} textarea
 * @param {{ getMembers: () => Array, getSelfId: () => string, profileOf?: (p: any) => any }} options
 */
export function createMentionPicker(textarea, { getMembers, getSelfId, profileOf }) {
  const list = el("div", { className: "mention-list" });
  const pop = el("div", {
    id: "composer-mention-pop",
    className: "mention-pop",
    role: "listbox",
    "aria-label": "멘션할 참가자",
    hidden: true,
  }, list);
  textarea.setAttribute("aria-controls", "composer-mention-pop");

  let items = [];
  let active = 0;
  let anchor = null; // { start, query }
  let composing = false;

  const isOpen = () => !pop.hidden;

  function candidates(query) {
    const q = normalize(query);
    const self = getSelfId();
    const people = (getMembers() || [])
      .filter((p) => p && !p.revoked && p.participant_id !== self)
      .map((p) => {
        const meta = kindMeta(p);
        return {
          id: p.participant_id,
          name: p.name,
          extra: [participantRoleLabel(p), meta.label],
          role: participantRoleLabel(p),
          avatar: buildAvatar(p.name, meta.id, "avatar-sm", profileOf ? profileOf(p) : null),
        };
      })
      .map((item) => ({ ...item, rank: rank(item, q) }))
      .filter((item) => item.rank >= 0)
      // 같은 순위 안에서는 방 참가자 순서를 지킨다(Array.sort는 안정 정렬).
      .sort((a, b) => a.rank - b.rank);
    const allItem = {
      id: ALL_ID,
      name: "모두",
      extra: ["방 전체", "전체 호출"],
      role: "방 전체",
      avatar: el("span", { className: "avatar avatar-sm mention-all-avatar", "aria-hidden": "true" }, icon("users", "avatar-icon")),
    };
    const allMatches = !q || ["모두", "전체", "다들"].some((word) => word.startsWith(q));
    return [...(allMatches ? [allItem] : []), ...people];
  }

  function paint() {
    list.replaceChildren(...items.map((item, index) => el("button", {
      type: "button",
      role: "option",
      tabindex: "-1",
      className: "mention-item",
      "aria-selected": String(index === active),
      dataset: { active: String(index === active), kind: item.id === ALL_ID ? "all" : "person" },
      onPointerdown: (event) => {
        // 포커스를 입력창에 둔 채로 고른다(모바일 키보드가 내려가지 않게).
        event.preventDefault();
        choose(index);
      },
    },
      item.avatar,
      el("span", { className: "mention-name", text: item.name }),
      el("span", { className: "mention-role", text: item.role }),
    )));
    const current = list.children[active];
    if (current && typeof current.scrollIntoView === "function") {
      current.scrollIntoView({ block: "nearest" });
    }
  }

  function close() {
    const was = isOpen();
    pop.hidden = true;
    textarea.setAttribute("aria-expanded", "false");
    items = [];
    anchor = null;
    list.replaceChildren();
    return was;
  }

  function choose(index) {
    const item = items[index];
    if (!item || !anchor) return;
    const caret = textarea.selectionStart ?? textarea.value.length;
    const value = textarea.value;
    const insert = `@${item.name} `;
    textarea.value = value.slice(0, anchor.start) + insert + value.slice(caret);
    const pos = anchor.start + insert.length;
    close();
    textarea.focus();
    textarea.setSelectionRange(pos, pos);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function sync() {
    if (composing) return;
    if (!textarea.value) {
      close();
      return;
    }
    const found = mentionQueryAt(textarea.value, textarea.selectionStart ?? textarea.value.length);
    if (!found) {
      close();
      return;
    }
    const next = candidates(found.query);
    if (!next.length) {
      close();
      return;
    }
    anchor = found;
    items = next;
    active = 0;
    pop.hidden = false;
    textarea.setAttribute("aria-expanded", "true");
    paint();
  }

  textarea.addEventListener("input", sync);
  textarea.addEventListener("compositionstart", () => { composing = true; });
  textarea.addEventListener("compositionend", () => { composing = false; sync(); });
  textarea.addEventListener("click", sync);
  textarea.addEventListener("keyup", (event) => {
    if (NAV_KEYS.has(event.key) || event.isComposing) return;
    sync();
  });
  textarea.addEventListener("blur", () => close());
  textarea.addEventListener("keydown", (event) => {
    if (!isOpen() || event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      active = (active + step + items.length) % items.length;
      paint();
      return;
    }
    if (event.key === "Enter") {
      // 전송 대신 고른 참가자를 넣는다(전송 판정기는 defaultPrevented를 보고 넘긴다).
      event.preventDefault();
      choose(active);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") close();
  });

  return {
    element: pop,
    close,
    refresh: () => { if (isOpen()) sync(); },
  };
}
