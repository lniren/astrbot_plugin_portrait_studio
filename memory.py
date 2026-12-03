"""对接 LivingMemory 的只读群内检索，提取成员本人说过的外貌词。"""

import asyncio
import importlib
import re

# 只带走可作外观提示的词组，源聊天的其余内容留在记忆插件中。
TRAIT = r"(?:黑色|棕色|栗色|灰色|银色|白色|金色|红色|蓝色|粉色|紫色|绿色|黑|棕|栗|灰|银|白|金|红|蓝|粉|紫|绿)?(?:长直发|长卷发|短卷发|短发|长发|卷发|直发|马尾|双马尾|刘海)|(?:黑框|金框|银框|圆框|方框|无框|细框)?眼镜|(?:圆|方|瓜子|鹅蛋)脸|(?:黑|棕|蓝|绿)色眼睛"
OWN_TRAIT = re.compile(
    r"(?:^|[，。！；、\s])我(?:本人|平时|一般)?(?:的发型是|的脸型是|的眼睛是|的头发是|是|留着?|戴着?|有|梳着?|扎着?)?\s*(?P<trait>"
    + TRAIT
    + r")(?=$|[，。！；、\s])"
)


def appearance(rows, origin, group, qq):
    """只采纳本群同一账号的肯定式自述，按原文提取外观词。"""
    traits = []
    for row in rows or []:
        if (
            not isinstance(row, dict)
            or str(row.get("sender_id")) != qq
            or row.get("role") != "user"
        ):
            continue
        if (
            row.get("session_id") != origin
            or str(row.get("group_id")) != group
            or (row.get("metadata") or {}).get("is_bot_message")
        ):
            continue
        for match in OWN_TRAIT.finditer(str(row.get("content", ""))[:1200]):
            if match["trait"] not in traits:
                traits.append(match["trait"])
    return traits


async def recall_appearance(context, event, qq, name):
    """复用宿主访问策略，并把召回缩小到当前群；插件缺席或无可核实来源时返回空串。"""
    group = str(event.get_group_id() or "")
    if not group or not qq:
        return ""
    try:
        async with asyncio.timeout(8):
            meta = context.get_registered_star("astrbot_plugin_livingmemory")
            plugin = getattr(meta, "star_cls", None)
            if not plugin or not getattr(meta, "activated", True):
                return ""
            scope_api = importlib.import_module(
                type(plugin).__module__.rsplit(".", 1)[0] + ".core.memory_scope"
            )
            cfg = plugin.config_manager
            origin = event.unified_msg_origin
            with scope_api.adapter_access(cfg, event):
                access = await scope_api.resolve_event_memory_access(
                    cfg, context, event
                )
                if not access.allowed:
                    return ""
                # 当前会话与可选频道分别受 LivingMemory 自身的读策略约束。
                scopes = [
                    s
                    for s in (access.scope, access.channel_scope)
                    if s and (s == origin or s == access.channel_scope)
                ]
                engine = plugin.initializer.memory_engine
                traits = []
                for scope in dict.fromkeys(scopes):
                    hits = await engine.search_memories(
                        query=f"{name} 发型 外貌 眼镜",
                        k=4,
                        session_id=scope,
                        persona_id=access.recall_persona_id,
                        track_access=False,
                    )
                    for hit in hits:
                        if hit.metadata.get(
                            "session_id"
                        ) != scope or not hit.metadata.get("has_source"):
                            continue
                        rows = await engine.get_memory_source(hit.doc_id)
                        traits.extend(appearance(rows, origin, group, qq))
                return "、".join(dict.fromkeys(traits))
    except Exception:
        # 选装插件版本变化或检索超时均不影响普通生图。
        return ""
