import {
  copyToClipboard,
  createConfirmModal,
  createLightbox,
  createTagEditor,
  createToaster,
  el,
  normText,
  parseScope,
  setButtonLoading,
} from "./components.js";
import { hydrateIcons, icon } from "./icons.js";

const byId = (id) => document.getElementById(id);

const MAX_REFS = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;

const MODEL_PRESETS = {
  openai: ["gpt-image-2", "gpt-image-1"],
  gemini: [
    "gemini-2.5-flash-image-preview",
    "gemini-2.0-flash-preview-image-generation",
  ],
};

const STYLE_PRESETS = [
  "自然配色、清晰构图",
  "清新日系插画、柔和光影",
  "通透水彩手绘、细腻纸纹",
  "电影感写实摄影、自然景深",
];

// 全局应用状态
let assets = [];
let settingsState = null;
let selected = null;
let photos = [];
let version = 0;
let generation = 0;
let kindFilter = "all";
let scopeFilterValue = "all";
let assetBaseline = "";
let settingsBaseline = "";
let draggingPhotoIdx = null;

// 缩略图与原图内存缓存 + 并发限制池
const thumbCache = new Map();
const fullCache = new Map();
let activeLoads = 0;
const loadQueue = [];

function enqueueLoad(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeLoads++;
      task()
        .then(resolve, reject)
        .finally(() => {
          activeLoads--;
          const next = loadQueue.shift();
          if (next) next();
        });
    };
    if (activeLoads < 4) run();
    else loadQueue.push(run);
  });
}

// 兼容 AstrBot 4.30+ AstrBotPluginView 与旧别名 AstrBotPluginPage
function getBridge() {
  return window.AstrBotPluginView || window.AstrBotPluginPage || null;
}

function applyBridgeContext(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (typeof ctx.isDark === "boolean") {
    document.documentElement.dataset.theme = ctx.isDark ? "dark" : "light";
  }
}

async function api(endpoint, data, method = "get") {
  const bridge = getBridge();
  if (!bridge) {
    throw Error("请从 AstrBot 管理面板的「插件 -> 影绘 -> 工作室」打开。");
  }
  const response =
    method === "get"
      ? await bridge.apiGet(endpoint, data)
      : await bridge.apiPost(endpoint, data);
  if (response?.status === "error") throw Error(response.message);
  return response?.status === "ok" ? response.data : response;
}

function loadThumb(imageId) {
  if (!thumbCache.has(imageId)) {
    const p = enqueueLoad(() => api("preview", { id: imageId, thumb: "1" })).catch(
      (err) => {
        thumbCache.delete(imageId);
        throw err;
      },
    );
    thumbCache.set(imageId, p);
  }
  return thumbCache.get(imageId);
}

function loadFullImage(imageId) {
  if (!fullCache.has(imageId)) {
    const p = enqueueLoad(() => api("preview", { id: imageId })).catch((err) => {
      fullCache.delete(imageId);
      throw err;
    });
    fullCache.set(imageId, p);
  }
  return fullCache.get(imageId);
}

// 初始化通用 UI 组件
hydrateIcons();

const notify = createToaster(byId("toastStack"), byId("status"));

const askConfirm = createConfirmModal({
  modal: byId("confirmModal"),
  titleEl: byId("confirmTitle"),
  descEl: byId("confirmDesc"),
  okBtn: byId("confirmOk"),
  cancelBtn: byId("confirmCancel"),
});

const lightbox = createLightbox({
  modal: byId("lightbox"),
  img: byId("lightboxImg"),
  caption: byId("lightboxCaption"),
  prevBtn: byId("lightboxPrev"),
  nextBtn: byId("lightboxNext"),
  closeBtn: byId("lightboxClose"),
  resolveFull: loadFullImage,
});

const aliasEditor = createTagEditor({
  box: byId("aliasBox"),
  chipsRoot: byId("aliasChips"),
  input: byId("aliasInput"),
  hiddenInput: byId("aliases"),
  counterEl: byId("aliasCount"),
  onWarn: (msg) => notify(msg, "error"),
  onChange: () => refreshAssetDirty(),
});

function handle(callback) {
  return async (event) => {
    event?.preventDefault?.();
    try {
      await callback(event);
    } catch (error) {
      notify(error?.message || "操作失败。", "error");
    }
  };
}

// ---------- 脏状态快照与检测 ----------
function snapshotAsset() {
  const kind = byId("kind").value;
  return JSON.stringify({
    kind,
    name: byId("name").value.trim(),
    qq: kind === "style" ? "" : byId("qq").value.trim(),
    aliases: aliasEditor.get(),
    scope: byId("scope").value.trim(),
    description: byId("description").value.trim(),
    photos: photos.map((p) => p.id || p.preview),
  });
}

function isAssetDirty() {
  return Boolean(assetBaseline) && snapshotAsset() !== assetBaseline;
}

function refreshAssetDirty() {
  const dirty = isAssetDirty();
  byId("assetDirtyBadge").hidden = !dirty;
  byId("resetAssetBtn").hidden = !dirty;
}

function snapshotSettings() {
  return JSON.stringify({
    bot_name: byId("bot_name").value.trim(),
    default_style: byId("default_style").value.trim(),
    primary_kind: byId("primary_kind").value,
    backup_kind: byId("backup_kind").value,
    primary_model: byId("primary_model").value.trim(),
    backup_model: byId("backup_model").value.trim(),
    primary_key: byId("primary_key").value.trim(),
    backup_key: byId("backup_key").value.trim(),
    groups: groupScopes.get(),
    private_users: privateScopes.get(),
  });
}

function refreshSettingsDirty() {
  const dirty = Boolean(settingsBaseline) && snapshotSettings() !== settingsBaseline;
  byId("settingsDirtyBadge").hidden = !dirty;
  byId("resetSettingsBtn").hidden = !dirty;
}

async function guardUnsavedAsset() {
  if (!isAssetDirty()) return true;
  return askConfirm({
    title: "放弃未保存的素材修改？",
    description: "当前表单有尚未保存的内容，切换后将丢失本次修改。",
    okText: "放弃修改",
    danger: true,
  });
}

// ---------- 顶栏摘要与快捷范围收集 ----------
function updateTopbarSummary() {
  const personCount = assets.filter((a) => a.kind === "person").length;
  const styleCount = assets.length - personCount;
  byId("assetCountBadge").textContent = String(assets.length);

  const gCount = settingsState?.groups?.length ?? 0;
  const pCount = settingsState?.private_users?.length ?? 0;
  byId("summaryText").textContent =
    `共 ${assets.length} 份档案（人物 ${personCount} · 风格 ${styleCount}）· 已开放 ${gCount} 个群聊 / ${pCount} 个私聊`;

  const primaryReady = Boolean(
    settingsState?.primary_key_set && settingsState?.primary_model?.trim(),
  );
  byId("nodeDot").classList.toggle("ok", primaryReady);
  byId("nodeDot").title = primaryReady ? "主生图节点已就绪" : "主生图节点待完善配置";
}

function collectKnownScopes() {
  const set = new Set(["public"]);
  for (const g of settingsState?.groups || []) set.add(g);
  for (const p of settingsState?.private_users || []) set.add(p);
  for (const a of assets) if (a.scope) set.add(a.scope);
  return [...set];
}

function updateScopeControls() {
  const scopes = collectKnownScopes();

  // 更新左侧目录范围筛选下拉
  const filterSelect = byId("scopeFilter");
  const prev = scopeFilterValue;
  filterSelect.replaceChildren(new Option("全部范围", "all"));
  for (const s of scopes) {
    const parsed = parseScope(s);
    const count = assets.filter((a) => a.scope === s).length;
    if (s !== "public" && count === 0 && !(settingsState?.groups || []).includes(s) && !(settingsState?.private_users || []).includes(s)) {
      continue;
    }
    const label = parsed.valid ? `${parsed.short} (${count})` : `${s} (${count})`;
    filterSelect.add(new Option(label, s));
  }
  scopeFilterValue = [...filterSelect.options].some((o) => o.value === prev) ? prev : "all";
  filterSelect.value = scopeFilterValue;

  // 更新右侧编辑器可见范围快捷胶囊
  const quickRoot = byId("scopeQuickChips");
  quickRoot.replaceChildren();
  const curScope = byId("scope").value.trim();
  for (const s of scopes.slice(0, 12)) {
    const parsed = parseScope(s);
    const chip = el("button", "quick-chip", parsed.valid ? parsed.short : s);
    chip.type = "button";
    chip.title = s;
    if (curScope === s) chip.classList.add("active");
    chip.onclick = () => {
      byId("scope").value = s;
      updateScopeValidation();
      refreshAssetDirty();
    };
    quickRoot.append(chip);
  }
}

function updateScopeValidation() {
  const val = byId("scope").value.trim();
  const badge = byId("scopeParsedBadge");
  const parsed = parseScope(val);
  badge.classList.remove("valid", "invalid");
  if (parsed.empty) {
    badge.textContent = "必填";
  } else if (parsed.valid) {
    badge.textContent = `✓ ${parsed.detail}`;
    badge.classList.add("valid");
  } else {
    badge.textContent = "格式须为 public 或 group/private:平台:数字";
    badge.classList.add("invalid");
  }
  for (const chip of byId("scopeQuickChips").querySelectorAll(".quick-chip")) {
    chip.classList.toggle("active", chip.title === val);
  }
}

// ---------- 左侧素材目录卡片列表 ----------
function updateKindFilterPills() {
  const personCount = assets.filter((a) => a.kind === "person").length;
  const styleCount = assets.length - personCount;
  const labels = {
    all: `全部 ${assets.length}`,
    person: `人物 ${personCount}`,
    style: `风格 ${styleCount}`,
  };
  for (const btn of document.querySelectorAll("[data-kind-filter]")) {
    const key = btn.getAttribute("data-kind-filter");
    btn.textContent = labels[key] || key;
    btn.classList.toggle("active", key === kindFilter);
  }
}

function list() {
  updateKindFilterPills();
  const root = byId("records");
  const rawTerm = byId("search").value;
  const term = normText(rawTerm);
  byId("clearSearch").hidden = !rawTerm;
  root.replaceChildren();

  const filtered = assets.filter((item) => {
    if (kindFilter !== "all" && item.kind !== kindFilter) return false;
    if (scopeFilterValue !== "all" && item.scope !== scopeFilterValue) return false;
    if (!term) return true;
    const haystack = [
      item.name,
      item.scope,
      item.qq || "",
      item.description || "",
      ...(item.aliases || []),
    ]
      .map(normText)
      .join(" ");
    return haystack.includes(term);
  });

  for (const item of filtered) {
    const card = el(
      "button",
      "record-card" + (selected?.id === item.id ? " selected" : ""),
    );
    card.type = "button";
    card.setAttribute("role", "listitem");

    const avatar = el(
      "span",
      `record-avatar ${item.images?.length ? "" : item.kind === "person" ? "avatar-person" : "avatar-style"}`,
    );
    const initial = [...(item.name || "?")][0] || "?";
    avatar.textContent = initial;

    if (item.images?.length) {
      const coverId = item.images[0];
      loadThumb(coverId)
        .then((src) => {
          if (!card.isConnected) return;
          const img = document.createElement("img");
          img.src = src;
          img.alt = "";
          avatar.classList.remove("avatar-person", "avatar-style");
          avatar.replaceChildren(img);
        })
        .catch(() => {});
    }

    const body = el("span", "record-body");
    const top = el("span", "record-top");
    top.append(
      el("span", "record-name", item.name),
      el(
        "span",
        `pill ${item.kind === "person" ? "pill-primary" : "pill-secondary"}`,
        item.kind === "person" ? "人物" : "风格",
      ),
    );

    const parsed = parseScope(item.scope);
    const meta = el("span", "record-meta");
    const scopeSpan = el("span", "record-scope", parsed.valid ? parsed.short : item.scope);
    scopeSpan.title = item.scope;
    const imgInfo = item.images?.length ? `${item.images.length} 张图` : "纯描述";
    meta.append(scopeSpan, el("span", "", `· ${imgInfo}`));
    if (item.qq) meta.append(el("span", "", `· QQ ${item.qq}`));

    body.append(top, meta);
    card.append(avatar, body);
    card.onclick = handle(async () => {
      if (selected?.id === item.id) {
        if (window.innerWidth <= 960) {
          document.querySelector(".editor-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        return;
      }
      if (!(await guardUnsavedAsset())) return;
      await edit(item);
      if (window.innerWidth <= 960) {
        document.querySelector(".editor-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    root.append(card);
  }

  if (!filtered.length) {
    const empty = el("div", "empty-state");
    const iconBox = el("div", "empty-icon");
    iconBox.append(icon("inbox"));
    empty.append(iconBox);
    if (!assets.length) {
      empty.append(
        el("strong", "", "还没有任何素材档案"),
        el("p", "", "建立人物外貌或画风档案后，可在群聊直接喊名字生图。"),
      );
    } else {
      empty.append(
        el("strong", "", "没有匹配的素材"),
        el("p", "", "可尝试调整搜索词或重置上方筛选条件。"),
      );
      const resetBtn = el("button", "btn btn-secondary btn-sm", "清空筛选");
      resetBtn.type = "button";
      resetBtn.onclick = () => {
        byId("search").value = "";
        kindFilter = "all";
        scopeFilterValue = "all";
        byId("scopeFilter").value = "all";
        list();
      };
      empty.append(resetBtn);
    }
    root.append(empty);
  }
}

// ---------- 右侧素材表单与参考图管理 ----------
function setKindUI(kind) {
  const val = kind === "style" ? "style" : "person";
  byId("kind").value = val;
  byId("qqLabel").hidden = val === "style";
  for (const card of document.querySelectorAll("[data-kind-option]")) {
    const active = card.getAttribute("data-kind-option") === val;
    card.classList.toggle("active", active);
    card.setAttribute("aria-checked", String(active));
  }
  byId("name").placeholder =
    val === "person" ? "例如：小林 / 阿白" : "例如：通透水彩 / 赛博霓虹";
  byId("description").placeholder =
    val === "person"
      ? "填写固定外貌特征（如：银色短发，黑框眼镜，琥珀色瞳孔；穿搭与动作由聊天时指定）"
      : "填写画风特征（如：柔和透明水彩笔触，冷色调光影，明显水彩纸纹理与留白）";
}

function updateCharCounters() {
  byId("nameCount").textContent = `${byId("name").value.length} / 60`;
  byId("descCount").textContent = `${byId("description").value.length} / 2000`;
}

function renderPhotos() {
  const root = byId("photos");
  root.replaceChildren();
  const newBytes = photos.reduce((acc, p) => acc + (p.bytes || 0), 0);
  const sizeHint =
    newBytes > 0 ? ` · 新增 ${(newBytes / (1024 * 1024)).toFixed(1)} MiB` : "";
  byId("photoQuota").textContent = `${photos.length} / ${MAX_REFS} 张${sizeHint}`;

  for (const [i, photo] of photos.entries()) {
    const frame = el("figure", "photo-card");
    frame.draggable = true;

    frame.addEventListener("dragstart", (e) => {
      draggingPhotoIdx = i;
      frame.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(i));
    });
    frame.addEventListener("dragend", () => {
      draggingPhotoIdx = null;
      frame.classList.remove("dragging");
      for (const c of root.querySelectorAll(".photo-card")) {
        c.classList.remove("drag-over");
      }
    });
    frame.addEventListener("dragover", (e) => {
      if (draggingPhotoIdx === null || draggingPhotoIdx === i) return;
      e.preventDefault();
      frame.classList.add("drag-over");
    });
    frame.addEventListener("dragleave", () => frame.classList.remove("drag-over"));
    frame.addEventListener("drop", (e) => {
      if (draggingPhotoIdx === null || draggingPhotoIdx === i) return;
      e.preventDefault();
      e.stopPropagation();
      const from = draggingPhotoIdx;
      draggingPhotoIdx = null;
      const [moved] = photos.splice(from, 1);
      photos.splice(i, 0, moved);
      renderPhotos();
      refreshAssetDirty();
    });

    if (photo.preview) {
      const img = document.createElement("img");
      img.src = photo.preview;
      img.alt = `参考图 ${i + 1}`;
      img.onclick = () => lightbox.open(photos, i);
      frame.append(img);
    } else {
      frame.append(el("div", "photo-skeleton", "加载中…"));
    }

    const badges = el("div", "photo-badges");
    badges.append(el("span", "photo-idx", `#${i + 1}`));
    if (!photo.id) badges.append(el("span", "photo-new", "新图"));

    const toolbar = el("div", "photo-toolbar");

    const zoomBtn = el("button", "photo-tool-btn");
    zoomBtn.type = "button";
    zoomBtn.title = "放大查看";
    zoomBtn.append(icon("zoom"));
    zoomBtn.onclick = () => lightbox.open(photos, i);

    const leftBtn = el("button", "photo-tool-btn");
    leftBtn.type = "button";
    leftBtn.title = "向前移动";
    leftBtn.disabled = i === 0;
    leftBtn.append(icon("arrowLeft"));
    leftBtn.onclick = () => {
      [photos[i - 1], photos[i]] = [photos[i], photos[i - 1]];
      renderPhotos();
      refreshAssetDirty();
    };

    const rightBtn = el("button", "photo-tool-btn");
    rightBtn.type = "button";
    rightBtn.title = "向后移动";
    rightBtn.disabled = i === photos.length - 1;
    rightBtn.append(icon("arrowRight"));
    rightBtn.onclick = () => {
      [photos[i + 1], photos[i]] = [photos[i], photos[i + 1]];
      renderPhotos();
      refreshAssetDirty();
    };

    const rmBtn = el("button", "photo-tool-btn danger");
    rmBtn.type = "button";
    rmBtn.title = "移除此图";
    rmBtn.append(icon("trash"));
    rmBtn.onclick = () => {
      photos.splice(i, 1);
      renderPhotos();
      refreshAssetDirty();
    };

    toolbar.append(zoomBtn, leftBtn, rightBtn, rmBtn);
    frame.append(badges, toolbar);
    root.append(frame);
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(Error("图片读取失败。"));
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const token = generation;

  const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
  if (files.some((f) => !allowedTypes.has(f.type))) {
    throw Error("仅支持静态 PNG、JPEG 或 WebP 格式图片。");
  }
  if (files.length + photos.length > MAX_REFS) {
    throw Error(`每份素材最多上传 ${MAX_REFS} 张参考图。`);
  }
  if (files.some((f) => f.size > MAX_IMAGE_BYTES)) {
    throw Error("单张参考图不能超过 8 MiB。");
  }
  const existingNewBytes = photos.reduce((acc, p) => acc + (p.bytes || 0), 0);
  const incomingBytes = files.reduce((acc, f) => acc + f.size, 0);
  if (existingNewBytes + incomingBytes > MAX_TOTAL_BYTES) {
    throw Error("单份素材总图片大小不能超过 24 MiB。");
  }

  const previews = await Promise.all(files.map(readFileAsDataUrl));
  if (token !== generation) return;
  for (let i = 0; i < previews.length; i++) {
    photos.push({
      preview: previews[i],
      full: previews[i],
      bytes: files[i].size,
    });
  }
  renderPhotos();
  refreshAssetDirty();
}

async function edit(item, presetScope = "") {
  const token = ++generation;
  selected = item;

  byId("editorModeBadge").textContent = item ? "编辑档案" : "新建档案";
  byId("editorModeBadge").className = item ? "pill pill-secondary" : "pill pill-primary";
  byId("assetTitle").textContent = item ? `编辑 · ${item.name}` : "新建素材";
  byId("remove").hidden = !item;
  byId("cancelRemove").hidden = true;
  byId("copyCmdBtn").hidden = !item;

  setKindUI(item?.kind ?? "person");
  for (const id of ["name", "qq", "description"]) {
    byId(id).value = item?.[id] ?? "";
  }
  const defaultScope =
    item?.scope ||
    presetScope ||
    (scopeFilterValue !== "all" ? scopeFilterValue : "") ||
    settingsState?.groups?.[0] ||
    "";
  byId("scope").value = defaultScope;
  aliasEditor.set(item?.aliases ?? []);
  byId("files").value = "";

  updateCharCounters();
  updateScopeControls();
  updateScopeValidation();

  const current = (item?.images ?? []).map((id) => ({ id, preview: null, full: null }));
  photos = current;
  assetBaseline = snapshotAsset();
  refreshAssetDirty();

  list();
  renderPhotos();

  // 并发加载缓存缩略图，瞬间呈现且防止串图
  await Promise.all(
    current.map(async (photo) => {
      try {
        const thumb = await loadThumb(photo.id);
        if (token !== generation) return;
        photo.preview = thumb;
        renderPhotos();
      } catch {
        // 个别缺失图保持占位
      }
    }),
  );
}

// ---------- 工作区 2：生图节点与会话白名单组件 ----------
function makeNode(prefix, title, subtitle) {
  const card = el("div", "card node-card");

  const head = el("div", "node-card-head");
  const titleWrap = el("div");
  titleWrap.append(el("h3", "", title), el("p", "card-sub", subtitle));
  const keyBadge = el("span", "pill pill-neutral", "未设置密钥");
  keyBadge.id = `${prefix}_key_badge`;
  head.append(titleWrap, keyBadge);

  // 保留隐藏 select 维持原本 ID 契约，上层提供可视化分段开关
  const select = document.createElement("select");
  select.id = `${prefix}_kind`;
  select.className = "sr-only";
  const entries = [
    ["openai", "OpenAI Images"],
    ["gemini", "Gemini 原生"],
  ];
  if (prefix === "backup") entries.unshift(["off", "关闭备用"]);
  for (const [value, text] of entries) select.add(new Option(text, value));

  const protoSwitch = el("div", "proto-switch");
  const protoBtns = new Map();
  for (const [value, text] of entries) {
    const btn = el("button", "proto-btn", text);
    btn.type = "button";
    btn.onclick = () => {
      select.value = value;
      syncNodeUI(prefix);
      refreshSettingsDirty();
    };
    protoBtns.set(value, btn);
    protoSwitch.append(btn);
  }

  const offNote = el(
    "div",
    "node-off-note",
    "备用节点已关闭。当主节点返回 HTTP 429（限流）或 503（服务繁忙）时将直接提示稍后重试。",
  );
  offNote.id = `${prefix}_off_note`;
  offNote.hidden = true;

  const fields = el("div", "node-fields");
  fields.id = `${prefix}_fields`;

  // 模型名输入 + 协议对应快捷预设胶囊
  const modelField = el("div", "field");
  const modelHead = el("div", "field-head");
  const modelLabel = el("label", "field-label", "模型名称");
  modelLabel.htmlFor = `${prefix}_model`;
  modelHead.append(modelLabel, el("span", "field-opt", "按官方模型 ID 填写"));
  const modelInput = document.createElement("input");
  modelInput.id = `${prefix}_model`;
  modelInput.className = "mono-input";
  modelInput.placeholder = "例如：gpt-image-2";
  modelInput.oninput = refreshSettingsDirty;

  const modelPicks = el("div", "quick-picks");
  modelPicks.append(el("span", "quick-picks-label", "快捷填入："));
  const modelChips = el("div", "quick-chips");
  modelChips.id = `${prefix}_model_chips`;
  modelPicks.append(modelChips);
  modelField.append(modelHead, modelInput, modelPicks);

  // API Key 输入 + 显隐眼睛按钮
  const keyField = el("div", "field");
  const keyHead = el("div", "field-head");
  const keyLabel = el("label", "field-label", "API Key");
  keyLabel.htmlFor = `${prefix}_key`;
  keyHead.append(keyLabel, el("span", "field-opt", "仅本地加密库存储"));
  const keyWrap = el("div", "input-with-btn");
  const keyInput = document.createElement("input");
  keyInput.id = `${prefix}_key`;
  keyInput.type = "password";
  keyInput.className = "mono-input";
  keyInput.autocomplete = "new-password";
  keyInput.placeholder = "输入 API Key";
  keyInput.oninput = refreshSettingsDirty;

  const eyeBtn = el("button", "eye-btn");
  eyeBtn.type = "button";
  eyeBtn.title = "显示 / 隐藏当前输入的密钥";
  eyeBtn.append(icon("eye"));
  eyeBtn.onclick = () => {
    const reveal = keyInput.type === "password";
    keyInput.type = reveal ? "text" : "password";
    eyeBtn.replaceChildren(icon(reveal ? "eyeOff" : "eye"));
  };
  keyWrap.append(keyInput, eyeBtn);
  keyField.append(keyHead, keyWrap);

  fields.append(modelField, keyField);
  card.append(head, select, protoSwitch, offNote, fields);
  card._protoBtns = protoBtns;
  byId("nodes").append(card);
}

function syncNodeUI(prefix) {
  const select = byId(`${prefix}_kind`);
  const kind = select.value;
  const card = select.closest(".node-card");
  for (const [val, btn] of card._protoBtns.entries()) {
    btn.classList.toggle("active", val === kind);
  }
  const isOff = kind === "off";
  byId(`${prefix}_fields`).hidden = isOff;
  byId(`${prefix}_off_note`).hidden = !isOff;

  const keySet = Boolean(settingsState?.[`${prefix}_key_set`]);
  const badge = byId(`${prefix}_key_badge`);
  if (isOff) {
    badge.textContent = "已停用";
    badge.className = "pill pill-neutral";
  } else if (keySet) {
    badge.textContent = "✓ 密钥已设置";
    badge.className = "pill pill-success";
  } else {
    badge.textContent = "待填写密钥";
    badge.className = "pill pill-warning";
  }

  // 刷新对应协议的常用模型快捷胶囊
  const chipsRoot = byId(`${prefix}_model_chips`);
  chipsRoot.replaceChildren();
  const presets = MODEL_PRESETS[kind] || [];
  const modelInput = byId(`${prefix}_model`);
  modelInput.placeholder =
    kind === "gemini"
      ? "例如：gemini-2.5-flash-image-preview"
      : "例如：gpt-image-2";
  for (const preset of presets) {
    const chip = el("button", "quick-chip", preset);
    chip.type = "button";
    if (modelInput.value.trim() === preset) chip.classList.add("active");
    chip.onclick = () => {
      modelInput.value = preset;
      syncNodeUI(prefix);
      refreshSettingsDirty();
    };
    chipsRoot.append(chip);
  }
}

function createScopeWhitelist({
  expectedKind,
  inputEl,
  addBtn,
  listEl,
  textareaEl,
  countEl,
  unit,
}) {
  let items = [];

  function render() {
    textareaEl.value = items.join("\n");
    countEl.textContent = `${items.length} ${unit}`;
    listEl.replaceChildren();

    if (!items.length) {
      listEl.append(
        el(
          "div",
          "scope-empty",
          expectedKind === "group"
            ? "暂未开放任何群聊。在目标群发送 /影绘 获取范围后粘贴添加。"
            : "暂未开放任何私聊。在私聊发送 /影绘 获取范围后粘贴添加。",
        ),
      );
      return;
    }

    for (const [idx, raw] of items.entries()) {
      const parsed = parseScope(raw);
      const row = el("div", "scope-row");
      const info = el("div", "scope-row-info");
      info.append(
        el("span", "pill pill-primary", parsed.platform || expectedKind),
        el("span", "scope-code", parsed.target ? `${parsed.target}` : raw),
      );
      info.title = raw;

      const actions = el("div", "scope-row-actions");

      const copyBtn = el("button", "mini-btn", "复制");
      copyBtn.type = "button";
      copyBtn.onclick = async () => {
        await copyToClipboard(raw);
        notify(`已复制 ${raw}`, "success");
      };

      const buildBtn = el("button", "mini-btn", "建素材");
      buildBtn.type = "button";
      buildBtn.title = "在此会话范围下新建素材档案";
      buildBtn.onclick = handle(async () => {
        if (!(await guardUnsavedAsset())) return;
        tab(false);
        await edit(null, raw);
        byId("name").focus();
      });

      const rmBtn = el("button", "mini-btn danger", "移除");
      rmBtn.type = "button";
      rmBtn.onclick = () => {
        items.splice(idx, 1);
        render();
        refreshSettingsDirty();
      };

      actions.append(copyBtn, buildBtn, rmBtn);
      row.append(info, actions);
      listEl.append(row);
    }
  }

  function addFromInput({ strict = false } = {}) {
    const rawText = inputEl.value.trim();
    if (!rawText) return;
    const tokens = rawText.split(/\s+/).filter(Boolean);
    const invalid = [];
    let added = 0;
    for (const token of tokens) {
      const parsed = parseScope(token);
      if (!parsed.valid || parsed.kind !== expectedKind) {
        invalid.push(token);
        continue;
      }
      if (!items.includes(token)) {
        items.push(token);
        added++;
      }
    }
    if (invalid.length) {
      const demo =
        expectedKind === "group" ? "group:qq:123456" : "private:qq:123456";
      const msg = `范围格式无效（应如 ${demo}）：${invalid[0]}`;
      if (strict) throw Error(msg);
      notify(msg, "error");
      return;
    }
    inputEl.value = "";
    if (added > 0) {
      render();
      refreshSettingsDirty();
    }
  }

  addBtn.onclick = () => addFromInput();
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addFromInput();
    }
  });
  inputEl.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    if (/\n/.test(text)) {
      e.preventDefault();
      inputEl.value = text;
      addFromInput();
    }
  });

  return {
    get({ strict = false } = {}) {
      if (inputEl.value.trim()) addFromInput({ strict });
      return items.slice();
    },
    set(list) {
      items = [...new Set((list || []).map((s) => String(s).trim()).filter(Boolean))];
      inputEl.value = "";
      render();
    },
  };
}

makeNode("primary", "主生图节点", "默认处理所有生图、合照与多图编辑请求");
makeNode("backup", "备用生图节点", "仅在主节点返回 429 或 503 时自动接管一次");

const groupScopes = createScopeWhitelist({
  expectedKind: "group",
  inputEl: byId("groupAddInput"),
  addBtn: byId("groupAddBtn"),
  listEl: byId("groupsList"),
  textareaEl: byId("groups"),
  countEl: byId("groupsCount"),
  unit: "个群",
});

const privateScopes = createScopeWhitelist({
  expectedKind: "private",
  inputEl: byId("privateAddInput"),
  addBtn: byId("privateAddBtn"),
  listEl: byId("privatesList"),
  textareaEl: byId("private_users"),
  countEl: byId("privatesCount"),
  unit: "人",
});

function updatePersonaAndStyleHelpers() {
  const personAssets = assets.filter((a) => a.kind === "person");
  const botVal = byId("bot_name").value.trim();
  const botHint = byId("botNameHint");
  if (!botVal) {
    botHint.textContent = "选填（留空则自拍由模型自由发挥）";
    botHint.className = "field-opt";
  } else {
    const matched = personAssets.find((a) =>
      [a.name, ...(a.aliases || [])].some((n) => normText(n) === normText(botVal)),
    );
    if (matched) {
      botHint.textContent = `✓ 已关联档案「${matched.name}」`;
      botHint.className = "scope-status valid";
    } else {
      botHint.textContent = "当前素材库尚无同名人物档案";
      botHint.className = "scope-status";
    }
  }

  const botChips = byId("botQuickChips");
  botChips.replaceChildren();
  const seenNames = new Set();
  for (const a of personAssets) {
    if (seenNames.has(a.name) || seenNames.size >= 8) continue;
    seenNames.add(a.name);
    const chip = el("button", "quick-chip", a.name);
    chip.type = "button";
    if (normText(botVal) === normText(a.name)) chip.classList.add("active");
    chip.onclick = () => {
      byId("bot_name").value = a.name;
      updatePersonaAndStyleHelpers();
      refreshSettingsDirty();
    };
    botChips.append(chip);
  }
  if (!seenNames.size) {
    botChips.append(el("span", "field-opt", "暂无已建档人物"));
  }

  const styleVal = byId("default_style").value.trim();
  const styleChips = byId("styleQuickChips");
  styleChips.replaceChildren();
  for (const preset of STYLE_PRESETS) {
    const chip = el("button", "quick-chip", preset);
    chip.type = "button";
    if (styleVal === preset) chip.classList.add("active");
    chip.onclick = () => {
      byId("default_style").value = preset;
      updatePersonaAndStyleHelpers();
      refreshSettingsDirty();
    };
    styleChips.append(chip);
  }
}

function populateSettingsForm(cfg) {
  version = cfg.revision;
  for (const field of [
    "bot_name",
    "default_style",
    "primary_kind",
    "backup_kind",
    "primary_model",
    "backup_model",
  ]) {
    byId(field).value = cfg[field] ?? "";
  }
  groupScopes.set(cfg.groups || []);
  privateScopes.set(cfg.private_users || []);

  for (const prefix of ["primary", "backup"]) {
    const keyInput = byId(`${prefix}_key`);
    keyInput.value = "";
    keyInput.type = "password";
    keyInput.placeholder = cfg[`${prefix}_key_set`]
      ? "已设置密钥，留空保存将保留原值"
      : "输入 API Key";
    syncNodeUI(prefix);
  }
  updatePersonaAndStyleHelpers();
  settingsBaseline = snapshotSettings();
  refreshSettingsDirty();
}

// ---------- 状态拉取与全局事件绑定 ----------
async function reload(targetId, { preserveAssetDraft = false } = {}) {
  const state = await api("state");
  assets = state.assets || [];
  settingsState = state.settings || {};
  populateSettingsForm(settingsState);
  updateTopbarSummary();
  updateScopeControls();

  const conn = byId("connBadge");
  conn.textContent = "已连接";
  conn.className = "pill pill-success";
  byId("hostAlert").hidden = true;

  if (preserveAssetDraft && isAssetDirty()) {
    if (selected) {
      selected = assets.find((a) => a.id === selected.id) ?? selected;
    }
    list();
    return;
  }

  const match = targetId ? assets.find((a) => a.id === targetId) ?? null : null;
  await edit(match);
}

function tab(showSettings) {
  byId("settingsPane").hidden = !showSettings;
  byId("library").hidden = showSettings;
  byId("settingsTab").setAttribute("aria-pressed", String(showSettings));
  byId("libraryTab").setAttribute("aria-pressed", String(!showSettings));
}

byId("settingsTab").onclick = () => tab(true);
byId("libraryTab").onclick = () => tab(false);

// 搜索与分类筛选
byId("search").oninput = list;
byId("clearSearch").onclick = () => {
  byId("search").value = "";
  list();
  byId("search").focus();
};
for (const btn of document.querySelectorAll("[data-kind-filter]")) {
  btn.onclick = () => {
    kindFilter = btn.getAttribute("data-kind-filter");
    list();
  };
}
byId("scopeFilter").onchange = (e) => {
  scopeFilterValue = e.target.value;
  list();
};

// 新建与类型卡片切换
byId("create").onclick = handle(async () => {
  if (!(await guardUnsavedAsset())) return;
  await edit(null);
  if (window.innerWidth <= 960) {
    document.querySelector(".editor-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  byId("name").focus();
});

byId("backToListBtn").onclick = () => {
  document.querySelector(".directory-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
};

for (const card of document.querySelectorAll("[data-kind-option]")) {
  card.onclick = () => {
    setKindUI(card.getAttribute("data-kind-option"));
    refreshAssetDirty();
  };
}
byId("kind").onchange = () => {
  setKindUI(byId("kind").value);
  refreshAssetDirty();
};

for (const id of ["name", "qq", "description"]) {
  byId(id).addEventListener("input", () => {
    updateCharCounters();
    refreshAssetDirty();
  });
}
byId("scope").addEventListener("input", () => {
  updateScopeValidation();
  refreshAssetDirty();
});

byId("resetAssetBtn").onclick = handle(async () => {
  await edit(selected);
  notify("已恢复到上次保存的状态。");
});

byId("copyCmdBtn").onclick = handle(async () => {
  const name = (byId("name").value.trim() || selected?.name || "").trim();
  if (!name) return;
  const cmd =
    byId("kind").value === "style"
      ? `/影绘 用 ${name} 的画风画 `
      : `/影绘 生成 ${name} 的自拍`;
  await copyToClipboard(cmd);
  notify(`已复制口令：${cmd}`, "success");
});

// 文件选择、拖拽与剪贴板粘贴上传
byId("files").onchange = handle(async () => {
  const chosen = [...byId("files").files];
  byId("files").value = "";
  await addImageFiles(chosen);
});

const dropzone = byId("dropzone");
dropzone.addEventListener("dragover", (e) => {
  if (draggingPhotoIdx !== null) return;
  e.preventDefault();
  dropzone.classList.add("dragover");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener(
  "drop",
  handle(async (e) => {
    dropzone.classList.remove("dragover");
    if (draggingPhotoIdx !== null) return;
    if (e.dataTransfer?.files?.length) {
      await addImageFiles(e.dataTransfer.files);
    }
  }),
);

document.addEventListener(
  "paste",
  handle(async (e) => {
    if (byId("library").hidden) return;
    const files = [...(e.clipboardData?.files || [])].filter((f) =>
      f.type.startsWith("image/"),
    );
    if (!files.length) return;
    e.preventDefault();
    await addImageFiles(files);
    notify(`已从剪贴板添加 ${files.length} 张参考图。`, "success");
  }),
);

// 保存与删除素材
byId("asset").onsubmit = handle(async () => {
  const saveBtn = byId("saveAssetBtn");
  const payload = {};
  for (const field of ["scope", "name", "description", "kind", "qq"]) {
    payload[field] = byId(field).value.trim();
  }
  if (payload.kind === "style") payload.qq = "";
  payload.aliases = aliasEditor.get({ strict: true });
  payload.images = photos.map(
    (p) => p.id || { upload: p.preview.split(",")[1] },
  );
  if (selected) {
    Object.assign(payload, { id: selected.id, revision: selected.revision });
  }

  setButtonLoading(saveBtn, true, "正在保存…");
  try {
    const id = await api("change", payload, "post");
    await reload(id);
    notify("素材档案已保存。", "success");
  } finally {
    setButtonLoading(saveBtn, false);
  }
});

byId("remove").onclick = handle(async () => {
  if (!selected) return;
  const confirmed = await askConfirm({
    title: `删除档案「${selected.name}」？`,
    description: `将永久移除该${selected.kind === "person" ? "人物" : "风格"}档案及其关联的 ${selected.images?.length || 0} 张参考图，此操作不可撤销。`,
    okText: "确认删除",
    danger: true,
  });
  if (!confirmed) return;
  await api(
    "change",
    { id: selected.id, revision: selected.revision, delete: true },
    "post",
  );
  await reload();
  notify("素材档案已删除。", "success");
});

// 配置页事件与提交
for (const id of ["bot_name", "default_style"]) {
  byId(id).addEventListener("input", () => {
    updatePersonaAndStyleHelpers();
    refreshSettingsDirty();
  });
}

byId("resetSettingsBtn").onclick = () => {
  if (settingsState) {
    populateSettingsForm(settingsState);
    notify("已撤销未保存的配置更改。");
  }
};

byId("settings").onsubmit = handle(async () => {
  const topBtn = byId("saveSettingsTopBtn");
  const botBtn = byId("saveSettingsBtn");
  const data = { revision: version };
  for (const field of [
    "bot_name",
    "default_style",
    "primary_kind",
    "backup_kind",
    "primary_model",
    "backup_model",
    "primary_key",
    "backup_key",
  ]) {
    data[field] = byId(field).value;
  }
  data.groups = groupScopes.get({ strict: true });
  data.private_users = privateScopes.get({ strict: true });

  setButtonLoading(topBtn, true, "保存中…");
  setButtonLoading(botBtn, true, "保存中…");
  try {
    await api("settings", data, "post");
    await reload(selected?.id, { preserveAssetDraft: true });
    notify("节点与会话配置已保存。", "success");
  } finally {
    setButtonLoading(topBtn, false);
    setButtonLoading(botBtn, false);
  }
});

// 使用指南弹窗与独立深浅色切换按钮
const guideModal = byId("guideModal");
byId("guideBtn").onclick = () => {
  guideModal.hidden = false;
};
byId("guideClose").onclick = () => {
  guideModal.hidden = true;
};
guideModal.addEventListener("click", (e) => {
  if (e.target === guideModal) guideModal.hidden = true;
});
document.addEventListener("keydown", (e) => {
  if (!guideModal.hidden && e.key === "Escape") guideModal.hidden = true;
});

byId("themeBtn").onclick = () => {
  const root = document.documentElement;
  const isDark =
    root.dataset.theme === "dark" ||
    (!root.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = isDark ? "light" : "dark";
};

// 启动：连接 AstrBot Bridge 并订阅实时主题上下文
(async function bootstrap() {
  const bridge = getBridge();
  if (!bridge) {
    byId("themeBtn").hidden = false;
    byId("hostAlert").hidden = false;
    byId("connBadge").textContent = "未连接宿主";
    byId("connBadge").className = "pill pill-warning";
    byId("summaryText").textContent = "当前在浏览器中独立打开，未接入 AstrBot 管理接口";
    await edit(null);
    return;
  }

  try {
    const ctx = await bridge.ready?.();
    applyBridgeContext(ctx || bridge.getContext?.());
    bridge.onContext?.(applyBridgeContext);
    await reload();
  } catch (error) {
    byId("connBadge").textContent = "连接异常";
    byId("connBadge").className = "pill pill-error";
    byId("hostAlert").hidden = false;
    byId("hostAlertText").textContent = error?.message || "无法加载工作室状态。";
    notify(error?.message || "连接失败。", "error");
  }
})();
