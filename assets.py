"""管理群、私聊与公共素材；聊天只能从当前可见范围读取。"""

import base64
import io
import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from pathlib import Path
import threading
from uuid import uuid4

from PIL import Image, ImageOps, UnidentifiedImageError

MAX_IMAGE = 8 * 1024 * 1024
MAX_REFS = 8
MAX_TOTAL = 24 * 1024 * 1024


class InputError(ValueError):
    """可以展示给群成员或管理员的操作错误。"""


def norm(value):
    """统一全半角、两端空白和大小写，用于精确查找。"""
    return unicodedata.normalize("NFKC", value).strip().casefold()


def image_type(data, limit=MAX_IMAGE):
    """检查静态图的实际格式、尺寸与完整性，再交给后端。"""
    if not data or len(data) > limit:
        raise InputError(f"单张图片须在 {limit // (1024 * 1024)} MiB 以内。")
    try:
        with Image.open(io.BytesIO(data)) as img:
            fmt = img.format
            if fmt not in {"PNG", "JPEG", "WEBP"} or getattr(img, "is_animated", False):
                raise InputError("请使用静态 PNG、JPEG 或 WebP。")
            if img.width * img.height > 24_000_000:
                raise InputError("参考图超过 2400 万像素。")
            img.verify()
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise InputError("参考图无法读取，请重新上传。") from exc
    return {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}[fmt]


def decode_image(encoded, limit=MAX_IMAGE):
    """在解码前限制大小，拒绝路径、URL 和损坏的 Base64。"""
    if not isinstance(encoded, str) or len(encoded) > ((limit + 2) // 3) * 4:
        raise InputError("图片数据超出限制。")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise InputError("图片编码无效，请重新上传。") from exc
    if len(data) > limit:
        raise InputError("图片数据超出限制。")
    return data


def check_scope(scope):
    """管理员显式选择公共范围，其他范围须带平台实例与会话编号。"""
    if not isinstance(scope, str) or not re.fullmatch(
        r"public|(?:group|private):[^:\s/]{1,100}:[0-9]{1,24}", scope
    ):
        raise InputError(
            "范围请填 public、group:平台实例:群号 或 private:平台实例:QQ号。"
        )
    return scope


class AssetStore:
    """SQLite 维护版本化档案；图像使用插件目录内的随机文件名。"""

    def __init__(self, root):
        """初始化空库，回收上次异常退出留下的无主图片。"""
        self.root = Path(root)
        self.images = self.root / "images"
        self.images.mkdir(parents=True, exist_ok=True)
        self.db = self.root / "assets.sqlite3"
        self._thumbs = {}
        self._thumb_lock = threading.Lock()
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL)"
            )
            conn.execute("BEGIN IMMEDIATE")
            retained = {
                key
                for (body,) in conn.execute("SELECT body FROM assets")
                for key in json.loads(body)["images"]
            }
            for file in self.images.glob("*.img"):
                if file.stem not in retained:
                    file.unlink(missing_ok=True)

    def listing(self, scope=None):
        """后台列出档案，聊天只列本范围与公共库；均不返回图片字节。"""
        with closing(sqlite3.connect(self.db)) as conn:
            rows = (
                conn.execute("SELECT body FROM assets")
                if scope is None
                else conn.execute(
                    "SELECT body FROM assets WHERE scope IN (?, 'public')", (scope,)
                )
            )
            return [json.loads(body) for (body,) in rows]

    def _image_path(self, key):
        """校验插件自身生成的图片编号并确认磁盘文件存在。"""
        if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{32}", key):
            raise InputError("素材图片编号无效。")
        path = self.images / (key + ".img")
        if not path.is_file():
            raise InputError("素材图片缺失，请管理员重新上传。")
        return path

    def read_image(self, key):
        """只打开插件自己生成的图片编号。"""
        return self._image_path(key).read_bytes()

    def read_thumbnail(self, key, size=192):
        """生成并缓存轻量 WebP 缩略图，保留透明通道供卡片目录预览。"""
        path = self._image_path(key)
        with self._thumb_lock:
            cached = self._thumbs.get(key)
        if cached is not None:
            return cached
        raw = path.read_bytes()
        image_type(raw)
        with Image.open(io.BytesIO(raw)) as img:
            thumb = ImageOps.exif_transpose(img).convert("RGBA")
            thumb.thumbnail((size, size), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            thumb.save(buf, format="WEBP", quality=82)
            data = buf.getvalue()
        with self._thumb_lock:
            if len(self._thumbs) >= 256:
                self._thumbs.pop(next(iter(self._thumbs)), None)
            self._thumbs[key] = data
        return data

    def change(self, form, *, delete=False):
        """保存或删除档案，按版本检测并发编辑，提交失败时回滚新增文件。"""
        uid = form.get("id") or uuid4().hex
        if not isinstance(uid, str) or not re.fullmatch("[a-f0-9]{32}", uid):
            raise InputError("档案编号无效。")
        created = []
        with closing(sqlite3.connect(self.db)) as conn:
            try:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT body FROM assets WHERE id=?", (uid,)
                ).fetchone()
                old = json.loads(row[0]) if row else {}
                if form.get("revision", 0) != old.get("revision", 0) or (
                    form.get("id") and not old
                ):
                    raise InputError("档案已被其他人修改或移除，请刷新后重试。")
                if delete:
                    if not old:
                        raise InputError("档案不存在。")
                    conn.execute("DELETE FROM assets WHERE id=?", (uid,))
                    kept = []
                else:
                    item = self._prepare(form, old, created)
                    item.update(id=uid, revision=old.get("revision", 0) + 1)
                    conn.execute(
                        "INSERT OR REPLACE INTO assets VALUES(?,?,?)",
                        (uid, item["scope"], json.dumps(item, ensure_ascii=False)),
                    )
                    kept = item["images"]
                conn.commit()
            except BaseException:
                conn.rollback()
                for key in created:
                    (self.images / (key + ".img")).unlink(missing_ok=True)
                raise
            for key in set(old.get("images", [])) - set(kept):
                with self._thumb_lock:
                    self._thumbs.pop(key, None)
                (self.images / (key + ".img")).unlink(missing_ok=True)
        return uid

    def _prepare(self, form, old, created):
        """校验元数据及图片归属；旧图按序保留，新图只接收上传字节。"""
        scope = check_scope(form.get("scope"))
        kind = form.get("kind")
        name = form.get("name", "")
        aliases = form.get("aliases", [])
        desc = form.get("description", "")
        qq = form.get("qq", "")
        if (
            kind not in ("person", "style")
            or not isinstance(name, str)
            or not 1 <= len(name.strip()) <= 60
        ):
            raise InputError("请选择素材类型并填写 1 至 60 字的名字。")
        if (
            not isinstance(aliases, list)
            or len(aliases) > 20
            or any(
                not isinstance(v, str) or not 1 <= len(v.strip()) <= 60 for v in aliases
            )
        ):
            raise InputError("别名最多 20 个，每个 1 至 60 字。")
        if (
            not isinstance(desc, str)
            or len(desc) > 2000
            or not isinstance(qq, str)
            or (qq and (kind != "person" or not re.fullmatch("[0-9]{1,24}", qq)))
        ):
            raise InputError("描述过长或 QQ 绑定无效。")
        refs = form.get("images", [])
        if (
            not isinstance(refs, list)
            or len(refs) > MAX_REFS
            or not (refs or desc.strip())
        ):
            raise InputError("至少填写描述或上传一张图，最多 8 张。")
        kept = []
        total = 0
        for ref in refs:
            if (
                isinstance(ref, str)
                and ref in old.get("images", [])
                and ref not in kept
            ):
                key = ref
                total += (self.images / (key + ".img")).stat().st_size
            elif isinstance(ref, dict) and set(ref) == {"upload"}:
                data = decode_image(ref["upload"])
                image_type(data)
                key = uuid4().hex
                created.append(key)
                (self.images / (key + ".img")).write_bytes(data)
                total += len(data)
            else:
                raise InputError("存在重复图片或不属于此档案的图片。")
            if total > MAX_TOTAL:
                raise InputError("单份素材总计最多 24 MiB。")
            kept.append(key)
        return dict(
            scope=scope,
            kind=kind,
            name=name.strip(),
            aliases=[a.strip() for a in aliases],
            qq=qq,
            description=desc.strip(),
            images=kept,
        )


def lookup(items, scope, kind, name, qq=""):
    """显式 QQ 优先，按当前范围再公共范围查找，同级歧义要求澄清。"""
    for area in (scope, "public"):
        pool = [a for a in items if a["scope"] == area and a["kind"] == kind]
        if qq:
            hits = [a for a in pool if a["qq"] == qq]
        else:
            hits = [
                a
                for a in pool
                if norm(name) in {norm(n) for n in [a["name"], *a["aliases"]]}
            ]
        if len(hits) > 1:
            raise InputError(
                "「" + name + "」对应多个档案，请使用唯一别名或请管理员核对 QQ 绑定。"
            )
        if hits:
            return hits[0]
    return None
