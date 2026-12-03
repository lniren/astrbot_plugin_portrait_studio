"""保存管理员节点与试用范围，读取后台视图时剔除 API Key。"""

import json
import sqlite3
from contextlib import closing

from .assets import InputError, check_scope
from .providers import get_nodes

DEFAULT = dict(
    primary_kind="openai",
    primary_model="",
    primary_key="",
    backup_kind="off",
    backup_model="",
    backup_key="",
    groups=[],
    private_users=[],
    bot_name="",
    default_style="自然配色、清晰构图",
    revision=0,
)


class Settings:
    """插件本地节点配置与试用名单，使用同一 SQLite 数据目录。"""

    def __init__(self, db):
        """创建单行配置表，首次运行保持空名单。"""
        self.db = db
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"
            )

    def read(self, *, masked=False, conn=None):
        """读取当前配置；仅在内部调用中提供密钥原文。"""
        if conn is None:
            with closing(sqlite3.connect(self.db)) as handle:
                return self.read(masked=masked, conn=handle)
        row = conn.execute("SELECT body FROM settings WHERE id=1").fetchone()
        cfg = DEFAULT | (json.loads(row[0]) if row else {})
        if masked:
            for field in ("primary_key", "backup_key"):
                cfg[field + "_set"] = bool(cfg.pop(field))
        return cfg

    def save(self, form):
        """在一次事务内更新并发版本；密钥留空保留旧值。"""
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            current = self.read(conn=conn)
            if current["revision"] != form.get("revision"):
                raise InputError("配置已更新，请刷新后重试。")
            cfg = current.copy()
            for key, value in form.items():
                if key not in DEFAULT or key == "revision":
                    continue
                if key in ("groups", "private_users"):
                    prefix = "group:" if key == "groups" else "private:"
                    if (
                        not isinstance(value, list)
                        or len(value) > 500
                        or any(not check_scope(s).startswith(prefix) for s in value)
                    ):
                        raise InputError("请按说明填写完整的试用范围。")
                    cfg[key] = list(dict.fromkeys(value))
                elif not isinstance(value, str) or len(value) > 1000:
                    raise InputError("配置项格式或长度无效。")
                elif value.strip() or not key.endswith("_key"):
                    cfg[key] = value.strip()
            get_nodes(cfg)
            cfg["revision"] += 1
            conn.execute(
                "INSERT OR REPLACE INTO settings VALUES(1,?)",
                (json.dumps(cfg, ensure_ascii=False),),
            )
