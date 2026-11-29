// 채팅 첨부 파일: 고른 즉시 서버에 올려 두고(최대 3개·파일당 2MB), 전송할 때 글에 묶는다.
// 말풍선에서는 그림을 바로 보여 주고, 문서는 이름·크기·저장 버튼으로 보여 준다.
// 열쇠는 늘 헤더로만 보내고, 저장 링크(href)에는 절대 넣지 않는다.
import { apiRequest } from "./api.js?v=2.8.0";
import { clearNode, el, icon } from "./dom.js?v=2.8.0";
import { errorMessage } from "./constants.js?v=2.8.0";

export const ATTACHMENT_ACCEPT = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
  "application/pdf", "text/plain", "text/markdown", "text/csv", "application/json", "application/zip",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".hwp", ".hwpx",
].join(",");
const LEAD = "파일 첨부";
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_MAX_FILES = 3;

export const formatFileBytes = (bytes) => bytes < 1_000_000
  ? `${Math.max(1, Math.ceil(bytes / 1000)).toLocaleString("ko-KR")} KB`
  : `${(bytes / 1_000_000).toFixed(1)} MB`;

export function postAttachment(room, auth, file) {
  return apiRequest(`/api/rooms/${encodeURIComponent(room)}/attachments`, {
    method: "POST", ...auth, file, filename: file.name,
  });
}

function attachmentPath(room, id) {
  return `/api/rooms/${encodeURIComponent(room)}/attachments/${encodeURIComponent(id)}`;
}

/** 고른 파일을 바로 올리고, 칩에서 지울 수 있게 한다. */
export function createAttachmentPicker(
  textarea,
  { available, active, getDrafts, setDrafts, changed, room, auth,
    maxBytes = () => DEFAULT_MAX_BYTES, maxFiles = () => DEFAULT_MAX_FILES },
) {
  const input = el("input", { type: "file", accept: ATTACHMENT_ACCEPT, multiple: true, hidden: true, tabindex: "-1" });
  const add = el("button", {
    type: "button", className: "btn composer-add-file", "aria-label": LEAD, title: LEAD,
    onClick: () => input.click(),
  }, icon("paperclip", "icon-sm"));
  const bar = el("div", { className: "attachment-draft", hidden: true });
  const status = el("p", { className: "composer-feedback", role: "status", hidden: true });
  let serial = 0;
  let locked = false;
  let progress = "";

  function show(message = "") {
    status.hidden = !message;
    status.textContent = message;
  }

  function refresh() {
    add.hidden = !available();
    add.disabled = locked;
    const drafts = getDrafts();
    bar.hidden = !drafts.length;
    clearNode(bar);
    for (const draft of drafts) {
      const remove = el("button", {
        type: "button", className: "icon-btn", disabled: locked || draft.uploading,
        "aria-label": `${draft.filename} 빼기`,
        onClick: () => {
          removeDraft(draft.localId);
          changed();
          textarea.focus();
        },
      }, icon("close", "icon-sm"));
      bar.append(el("div", { className: "attachment-chip", dataset: { state: draft.uploading ? "uploading" : "ready" } },
        icon("file", "icon-sm"),
        el("span", { className: "attachment-chip-name", text: draft.filename, title: draft.filename }),
        el("span", { className: "attachment-chip-size", text: draft.uploading ? "올리는 중…" : formatFileBytes(draft.bytes) }),
        remove,
      ));
    }
  }

  function removeDraft(localId) {
    setDrafts(getDrafts().filter((draft) => draft.localId !== localId));
    refresh();
  }

  function clear() {
    serial++;
    setDrafts([]);
    progress = "";
    show();
    refresh();
  }

  async function select(files) {
    if (!available() || locked) return;
    const roomAvailable = maxFiles() - getDrafts().length;
    const chosen = [...files].filter(Boolean);
    if (!chosen.length) return;
    if (chosen.length > roomAvailable) {
      show(`한 글에 파일 ${maxFiles()}개까지 붙일 수 있습니다.`);
      if (roomAvailable <= 0) return;
    }
    const job = serial;
    for (const file of chosen.slice(0, Math.max(0, roomAvailable))) {
      if (file.size > maxBytes()) {
        show(errorMessage({ code: "attachment_too_large", attachmentMaxBytes: maxBytes() }));
        continue;
      }
      if (file.size <= 0) {
        show("빈 파일은 붙일 수 없습니다.");
        continue;
      }
      const localId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const draft = { localId, filename: file.name || "file", bytes: file.size, mime: file.type || "", uploading: true };
      setDrafts([...getDrafts(), draft]);
      show(`${file.name} 올리는 중…`);
      refresh();
      changed();
      try {
        const target = room();
        if (!target) throw new Error("room changed");
        const result = await postAttachment(target, auth(), file);
        const saved = result.attachment;
        if (job !== serial || !active() || !saved) return;
        setDrafts(getDrafts().map((item) => item.localId === localId ? {
          localId, id: saved.id, filename: saved.filename, bytes: saved.bytes, mime: saved.mime,
          inline: saved.inline, uploading: false,
        } : item));
        show();
      } catch (err) {
        if (job !== serial) return;
        setDrafts(getDrafts().filter((item) => item.localId !== localId));
        show(errorMessage(err));
      } finally {
        if (job === serial && active()) {
          refresh();
          changed();
        }
      }
    }
  }

  input.addEventListener("change", () => {
    void select(input.files);
    input.value = "";
  });
  textarea.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length || !available()) return;
    event.preventDefault();
    void select(files);
  });

  refresh();
  return {
    buttons: [input, add], bar, status, refresh, clear, show,
    get uploading() { return getDrafts().some((draft) => draft.uploading); },
    lock(value) { locked = value; refresh(); },
  };
}

/** 말풍선 안의 첨부: 그림은 바로, 문서는 파일 카드로. */
export function createAttachmentViewer() {
  const urls = new Map();
  let dialog;

  function forget(id) {
    const item = urls.get(id);
    urls.delete(id);
    if (item?.url) URL.revokeObjectURL(item.url);
    if (dialog?.dataset.attachment === String(id)) dialog.close();
  }

  function clear() {
    for (const id of [...urls.keys()]) forget(id);
  }

  function keep(ids) {
    const live = new Set(ids);
    for (const id of urls.keys()) if (!live.has(id)) forget(id);
  }

  function close() { dialog?.close(); }

  function openViewer(attachment, url, trigger) {
    close();
    const frame = el("dialog", { className: "image-dialog", "aria-label": "첨부 그림 크게 보기",
      dataset: { attachment: attachment.id } },
      el("div", { className: "image-dialog-inner" },
        el("div", { className: "action-row image-dialog-actions" },
          el("a", { className: "btn", href: url, download: attachment.filename, text: "저장" }),
          el("button", { type: "button", className: "icon-btn", "aria-label": "첨부 닫기",
            onClick: () => frame.close() }, icon("close")),
        ),
        el("img", { alt: attachment.filename, src: url }),
      ),
    );
    frame.addEventListener("click", (event) => {
      if (event.target === frame) frame.close();
    });
    frame.addEventListener("close", () => {
      frame.remove();
      if (dialog === frame) dialog = null;
      requestAnimationFrame(() => {
        if (dialog?.open) return;
        if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      });
    }, { once: true });
    dialog = frame;
    document.body.append(frame);
    frame.showModal();
    frame.querySelector(".icon-btn")?.focus();
  }

  function save(attachment, button, action, room, auth, onError) {
    const item = urls.get(attachment.id);
    if (item?.url) {
      const link = el("a", { href: item.url, download: attachment.filename });
      link.click();
      return;
    }
    button.disabled = true;
    action.textContent = "받는 중…";
    apiRequest(attachmentPath(room, attachment.id), { ...auth, asBlob: "any" })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        urls.set(attachment.id, { url });
        const link = el("a", { href: url, download: attachment.filename });
        link.click();
      })
      .catch((err) => onError?.(err))
      .finally(() => {
        button.disabled = false;
        action.textContent = "저장";
      });
  }

  function render(message, { room, auth, isCurrent, onError }) {
    const list = message.attachments ?? [];
    if (!list.length) return null;
    const box = el("div", { className: "msg-attachments" });
    for (const attachment of list) {
      if (attachment.inline) {
        const picture = el("img", { alt: "", "aria-hidden": "true" });
        const frame = el("button", { type: "button", className: "msg-attachment-image",
          "aria-label": `${attachment.filename} 크게 보기` }, picture);
        const load = async () => {
          try {
            let item = urls.get(attachment.id);
            if (!item?.url && !item?.pending) {
              const entry = { pending: apiRequest(attachmentPath(room, attachment.id), { ...auth, asBlob: "any" })
                .then((blob) => {
                  entry.url = URL.createObjectURL(blob);
                  return entry.url;
                }).finally(() => { entry.pending = null; }) };
              urls.set(attachment.id, entry);
              item = entry;
            }
            const url = item.url ?? await item.pending;
            if (!url || !isCurrent() || !frame.isConnected) return;
            picture.src = url;
            picture.alt = attachment.filename;
            picture.removeAttribute("aria-hidden");
            // 마지막 글의 그림이 늦게 도착해도 대화가 맨 아래에 머물게 한다.
            picture.addEventListener("load", () => {
              const log = frame.closest('[role="log"]');
              if (log && frame.closest("article") === log.lastElementChild) log.scrollTop = log.scrollHeight;
            }, { once: true });
          } catch (err) {
            if (!isCurrent() || !frame.isConnected) return;
            frame.replaceWith(el("div", { className: "msg-file msg-file-failed", text: `${attachment.filename} · 불러오지 못했습니다` }));
            onError?.(err);
          }
        };
        frame.addEventListener("click", () => {
          const url = urls.get(attachment.id)?.url;
          if (url) openViewer(attachment, url, frame);
        });
        // 첨부 그림은 크기 정보가 없어 지연 관찰만으로는 자리(0×0)가 잡히지 않을 수 있으므로 바로 받는다.
        queueMicrotask(() => { if (frame.isConnected) void load(); });
        box.append(el("div", { className: "msg-attachment-frame" }, frame));
        continue;
      }
      const action = el("span", { className: "msg-file-action", text: "저장" });
      const button = el("button", {
        type: "button", className: "msg-file",
        "aria-label": `${attachment.filename} 저장`,
        onClick: () => save(attachment, button, action, room, auth, onError),
      },
        icon("file", "icon-sm"),
        el("span", { className: "msg-file-name", text: attachment.filename }),
        el("span", { className: "msg-file-size", text: formatFileBytes(attachment.bytes) }),
        action,
        icon("download", "icon-sm msg-file-download"),
      );
      box.append(button);
    }
    return box;
  }

  return { render, forget, keep, clear };
}
