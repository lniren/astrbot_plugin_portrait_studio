"use strict";
const byId = (id) => document.getElementById(id);
let assets = [],
  selected = null,
  photos = [],
  version = 0,
  generation = 0;

// 用文字节点呈现群内名称与描述，所有素材字段均作为普通文本。
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
// 兼容宿主原样返回与已经解包的 bridge 响应。
async function api(endpoint, data, method = "get") {
  const bridge = window.AstrBotPluginPage;
  if (!bridge) throw Error("请从 AstrBot 插件页面打开工作室。");
  const response =
    method === "get"
      ? await bridge.apiGet(endpoint, data)
      : await bridge.apiPost(endpoint, data);
  if (response?.status === "error") throw Error(response.message);
  return response?.status === "ok" ? response.data : response;
}
// 显示可由屏幕阅读器播报的反馈。
function status(text, failed = false) {
  byId("status").textContent = text;
  byId("status").classList.toggle("error", failed);
}
// 集中处理交互异常，使失败的编辑保留在表单内。
function handle(callback) {
  return async (event) => {
    event.preventDefault();
    try {
      await callback(event);
    } catch (error) {
      status(error.message || "操作失败。", true);
    }
  };
}
// 列表按可检索的元数据过滤，不在列表请求中传输图片。
function list() {
  const root = byId("records"),
    term = byId("search").value.normalize("NFKC").toLowerCase();
  root.replaceChildren();
  for (const item of assets) {
    if (
      ![item.name, item.scope, ...item.aliases]
        .join(" ")
        .normalize("NFKC")
        .toLowerCase()
        .includes(term)
    )
      continue;
    const button = element("button", item.name);
    button.className = "record" + (selected?.id === item.id ? " selected" : "");
    button.append(
      element(
        "small",
        (item.kind === "person" ? "人物 · " : "风格 · ") + item.scope,
      ),
    );
    button.onclick = handle(() => edit(item));
    root.append(button);
  }
  if (!root.childElementCount)
    root.append(
      element(
        "small",
        assets.length ? "没有匹配的素材。" : "点「新建」添加第一份素材。",
      ),
    );
}
// 渲染预览并允许在提交前移除单张图。
function renderPhotos() {
  byId("photos").replaceChildren();
  for (const [i, photo] of photos.entries()) {
    const frame = element("figure", ""),
      img = document.createElement("img"),
      button = element("button", "移除");
    if (photo.preview) img.src = photo.preview;
    img.alt = "参考图 " + (i + 1);
    button.type = "button";
    button.onclick = () => {
      photos.splice(i, 1);
      renderPhotos();
    };
    frame.append(img, button);
    byId("photos").append(frame);
  }
}
// 切换素材时隔离尚在进行的异步预览，防止串图。
async function edit(item) {
  const token = ++generation;
  selected = item;
  byId("assetTitle").textContent = item ? "编辑素材" : "新建素材";
  byId("remove").hidden = !item;
  byId("remove").textContent = "删除档案";
  byId("cancelRemove").hidden = true;
  for (const id of ["name", "qq", "description", "scope"])
    byId(id).value = item?.[id] ?? "";
  byId("kind").value = item?.kind ?? "person";
  byId("qqLabel").hidden = byId("kind").value === "style";
  byId("aliases").value = (item?.aliases ?? []).join("，");
  byId("files").value = "";
  const current = (item?.images ?? []).map((id) => ({ id }));
  photos = current;
  list();
  renderPhotos();
  for (const photo of current.slice()) {
    const preview = await api("preview", { id: photo.id });
    if (token !== generation) return;
    photo.preview = preview;
    renderPhotos();
  }
}
// 文件读取仅在本地预览，保存时才发送给管理接口。
function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(Error("图片读取失败。"));
    reader.readAsDataURL(file);
  });
}
// 为主备节点创建同样的编辑控件，密钥字段仅可写入。
function makeNode(prefix, title) {
  const block = element("div", "");
  block.className = "node";
  block.append(element("h3", title));
  for (const [field, caption] of [
    ["kind", "接口"],
    ["model", "模型名"],
    ["key", "API Key"],
  ]) {
    const label = element("label", caption),
      input = document.createElement(field === "kind" ? "select" : "input");
    input.id = prefix + "_" + field;
    if (field === "kind") {
      const entries = [
        ["openai", "OpenAI Images"],
        ["gemini", "Gemini"],
      ];
      if (prefix === "backup") entries.unshift(["off", "关闭"]);
      for (const [value, text] of entries) input.add(new Option(text, value));
    }
    if (field === "key") {
      input.type = "password";
      input.autocomplete = "new-password";
    }
    label.append(input);
    block.append(label);
  }
  byId("nodes").append(block);
}
// 刷新持久化后的目录、版本和密钥状态。
async function reload(id) {
  const state = await api("state");
  assets = state.assets;
  const cfg = state.settings;
  version = cfg.revision;
  for (const field of [
    "bot_name",
    "default_style",
    "primary_kind",
    "backup_kind",
    "primary_model",
    "backup_model",
  ])
    byId(field).value = cfg[field];
  for (const field of ["groups", "private_users"])
    byId(field).value = cfg[field].join("\n");
  for (const prefix of ["primary", "backup"]) {
    const key = byId(prefix + "_key");
    key.value = "";
    key.placeholder = cfg[prefix + "_key_set"]
      ? "已设置，留空保留"
      : "输入 API Key";
  }
  await edit(assets.find((a) => a.id === id) ?? null);
}
// 在同一页切换目录与节点配置，保留当前草稿。
function tab(settings) {
  byId("settingsPane").hidden = !settings;
  byId("library").hidden = settings;
  byId("settingsTab").setAttribute("aria-pressed", String(settings));
  byId("libraryTab").setAttribute("aria-pressed", String(!settings));
}
byId("settingsTab").onclick = () => tab(true);
byId("libraryTab").onclick = () => tab(false);
byId("search").oninput = list;
byId("create").onclick = handle(() => edit(null));
byId("kind").onchange = () => {
  byId("qqLabel").hidden = byId("kind").value === "style";
};
byId("files").onchange = handle(async () => {
  const files = [...byId("files").files],
    token = generation;
  if (
    files.length + photos.length > 8 ||
    files.some((f) => f.size > 8 * 1024 * 1024)
  )
    throw Error("最多 8 张图，每张最多 8 MiB。");
  const previews = await Promise.all(files.map(readFile));
  if (token !== generation) return;
  photos.push(...previews.map((preview) => ({ preview })));
  renderPhotos();
  byId("files").value = "";
});
byId("asset").onsubmit = handle(async () => {
  const payload = {};
  for (const field of ["scope", "name", "description", "kind", "qq"])
    payload[field] = byId(field).value.trim();
  if (payload.kind === "style") payload.qq = "";
  payload.aliases = byId("aliases")
    .value.split(/[,，\n]/)
    .map((v) => v.trim())
    .filter(Boolean);
  payload.images = photos.map(
    (p) => p.id || { upload: p.preview.split(",")[1] },
  );
  if (selected)
    Object.assign(payload, { id: selected.id, revision: selected.revision });
  const id = await api("change", payload, "post");
  await reload(id);
  status("素材已保存。");
});
byId("remove").onclick = handle(async () => {
  if (!selected) return;
  if (byId("cancelRemove").hidden) {
    byId("cancelRemove").hidden = false;
    byId("remove").textContent = "确认删除";
    status("将删除「" + selected.name + "」及其参考图。");
    return;
  }
  await api(
    "change",
    { id: selected.id, revision: selected.revision, delete: true },
    "post",
  );
  await reload();
  status("素材已删除。");
});
byId("cancelRemove").onclick = () => {
  byId("cancelRemove").hidden = true;
  byId("remove").textContent = "删除档案";
  status("");
};
byId("settings").onsubmit = handle(async () => {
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
  ])
    data[field] = byId(field).value;
  for (const field of ["groups", "private_users"])
    data[field] = byId(field).value.split(/\s+/).filter(Boolean);
  await api("settings", data, "post");
  await reload(selected?.id);
  status("配置已保存。");
});
makeNode("primary", "主节点");
makeNode("backup", "备用节点");
Promise.resolve(window.AstrBotPluginPage?.ready?.())
  .then(() => reload())
  .then(() => status(""))
  .catch((error) => status(error.message, true));
