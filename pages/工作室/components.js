// 通用安全 UI 原语与可复用交互组件（所有用户输入仅走 textContent / value）
import { icon } from "./icons.js";

const SCOPE_RE = /^(?:public|(group|private):([^:\s/]{1,100}):([0-9]{1,24}))$/;

export function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "" && text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

export function normText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase();
}

export function parseScope(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { valid: false, empty: true, raw: "" };
  const m = SCOPE_RE.exec(value);
  if (!m) return { valid: false, empty: false, raw: value };
  if (value === "public") {
    return {
      valid: true,
      kind: "public",
      raw: "public",
      short: "公共共享",
      detail: "跨群与私聊公共可见",
    };
  }
  const [, kind, platform, target] = m;
  const prefix = kind === "group" ? "群聊" : "私聊";
  return {
    valid: true,
    kind,
    platform,
    target,
    raw: value,
    short: `${prefix} · ${target}`,
    detail: `${prefix} · 平台 ${platform} · ${target}`,
  };
}

export function createToaster(stackEl, srStatusEl) {
  return function notify(text, type = "info") {
    if (srStatusEl) srStatusEl.textContent = text || "";
    if (!text || !stackEl) return;
    const card = el("div", `toast toast-${type}`);
    const icWrap = el("span", "toast-icon");
    icWrap.append(icon(type === "error" ? "alert" : "check"));
    const msg = el("span", "toast-msg", text);
    const close = el("button", "toast-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "关闭提示");
    const remove = () => card.remove();
    close.onclick = remove;
    card.append(icWrap, msg, close);
    stackEl.append(card);
    while (stackEl.childElementCount > 4) stackEl.firstElementChild?.remove();
    setTimeout(remove, type === "error" ? 6500 : 3800);
  };
}

export async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 受限 iframe 中可能未授权 Clipboard API，自动回退 execCommand
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    area.remove();
  }
  return ok;
}

export function createConfirmModal({ modal, titleEl, descEl, okBtn, cancelBtn }) {
  let resolver = null;

  function close(result) {
    modal.hidden = true;
    const done = resolver;
    resolver = null;
    if (done) done(result);
  }

  cancelBtn.onclick = () => close(false);
  okBtn.onclick = () => close(true);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) close(false);
  });
  document.addEventListener("keydown", (e) => {
    if (!modal.hidden && e.key === "Escape") close(false);
  });

  return function ask({ title = "确认操作", description = "", okText = "确认", danger = true }) {
    if (resolver) resolver(false);
    titleEl.textContent = title;
    descEl.textContent = description;
    okBtn.textContent = okText;
    okBtn.className = danger ? "btn btn-danger" : "btn btn-primary";
    modal.hidden = false;
    cancelBtn.focus();
    return new Promise((resolve) => {
      resolver = resolve;
    });
  };
}

export function createTagEditor({
  box,
  chipsRoot,
  input,
  hiddenInput,
  counterEl,
  max = 20,
  maxLen = 60,
  onWarn,
  onChange,
}) {
  let tags = [];

  function sync(trigger = true) {
    chipsRoot.replaceChildren();
    for (const [idx, tag] of tags.entries()) {
      const chip = el("span", "tag-chip");
      chip.append(el("span", "", tag));
      const rm = el("button", "", "×");
      rm.type = "button";
      rm.title = `移除别名 ${tag}`;
      rm.onclick = (e) => {
        e.stopPropagation();
        tags.splice(idx, 1);
        sync(true);
      };
      chip.append(rm);
      chipsRoot.append(chip);
    }
    hiddenInput.value = tags.join("，");
    if (counterEl) counterEl.textContent = `${tags.length} / ${max} 个`;
    if (trigger && onChange) onChange(tags);
  }

  function addRaw(raw, { strict = false } = {}) {
    const parts = String(raw ?? "")
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    let changed = false;
    for (const part of parts) {
      if (part.length > maxLen) {
        const msg = `单个别名最多 ${maxLen} 个字。`;
        if (strict) throw Error(msg);
        onWarn?.(msg);
        continue;
      }
      if (tags.some((t) => normText(t) === normText(part))) continue;
      if (tags.length >= max) {
        const msg = `最多添加 ${max} 个别名。`;
        if (strict) throw Error(msg);
        onWarn?.(msg);
        break;
      }
      tags.push(part);
      changed = true;
    }
    if (changed) sync(true);
  }

  box.addEventListener("click", () => input.focus());

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "," || e.key === "，") {
      if (input.value.trim()) {
        e.preventDefault();
        addRaw(input.value);
        input.value = "";
      } else if (e.key === "Enter") {
        // 别名框为空时按回车不误触外层表单或打断操作
        e.preventDefault();
      }
    } else if (e.key === "Backspace" && !input.value && tags.length) {
      tags.pop();
      sync(true);
    }
  });

  input.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    if (/[,，\n]/.test(text)) {
      e.preventDefault();
      addRaw(text);
    }
  });

  input.addEventListener("blur", () => {
    if (input.value.trim()) {
      addRaw(input.value);
      input.value = "";
    }
  });

  return {
    get({ strict = false } = {}) {
      if (input.value.trim()) {
        addRaw(input.value, { strict });
        input.value = "";
      }
      return tags.slice();
    },
    set(list) {
      tags = (list || []).map((v) => String(v).trim()).filter(Boolean).slice(0, max);
      input.value = "";
      sync(false);
    },
  };
}

export function createLightbox({ modal, img, caption, prevBtn, nextBtn, closeBtn, resolveFull }) {
  let items = [];
  let index = 0;
  let ticket = 0;

  async function showAt(nextIdx) {
    if (!items.length) return;
    index = (nextIdx + items.length) % items.length;
    const item = items[index];
    const currentTicket = ++ticket;
    caption.textContent = `参考图 #${index + 1} / ${items.length}${item.id ? "" : "（待上传新图）"}`;
    prevBtn.hidden = items.length <= 1;
    nextBtn.hidden = items.length <= 1;
    img.src = item.full || item.preview || "";
    if (item.id && !item.full && resolveFull) {
      try {
        const full = await resolveFull(item.id);
        if (currentTicket === ticket && full) {
          item.full = full;
          img.src = full;
        }
      } catch {
        // 保留已展示的缩略图兜底
      }
    }
  }

  function close() {
    modal.hidden = true;
    img.removeAttribute("src");
  }

  prevBtn.onclick = () => showAt(index - 1);
  nextBtn.onclick = () => showAt(index + 1);
  closeBtn.onclick = close;
  modal.addEventListener("click", (e) => {
    if (e.target === modal) close();
  });
  document.addEventListener("keydown", (e) => {
    if (modal.hidden) return;
    if (e.key === "Escape") close();
    else if (e.key === "ArrowLeft") showAt(index - 1);
    else if (e.key === "ArrowRight") showAt(index + 1);
  });

  return {
    open(list, startIdx = 0) {
      items = list;
      if (!items.length) return;
      modal.hidden = false;
      showAt(startIdx);
    },
    close,
  };
}

export function setButtonLoading(btn, loading, loadingText) {
  if (!btn) return;
  if (loading) {
    if (!btn.dataset.origLabel) {
      btn.dataset.origLabel = btn.querySelector("span:last-child")?.textContent || "保存";
    }
    btn.disabled = true;
    btn.classList.add("is-loading");
    const spin = el("span", "spinner");
    const txt = el("span", "", loadingText || "处理中…");
    btn.replaceChildren(spin, txt);
  } else {
    btn.disabled = false;
    btn.classList.remove("is-loading");
    const orig = btn.dataset.origLabel || "保存";
    delete btn.dataset.origLabel;
    btn.replaceChildren(icon("check"), el("span", "", orig));
  }
}
