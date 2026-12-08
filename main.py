"""AstrBot 4.30 的命令、LLM 工具和后台接口入口。"""

import asyncio
import base64
import copy
import json

import httpx
from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.message_components import At, Image, Plain, Reply
from astrbot.api.provider import ProviderRequest
from astrbot.api.star import Context, Star, StarTools
from astrbot.api.web import request
from astrbot.core.star.filter.command import GreedyStr

from .assets import AssetStore, InputError, MAX_REFS, decode_image, image_type, norm
from .drawing import PLANNER, build, parse_plan, simple_plan
from .memory import recall_appearance
from .providers import generate, get_nodes
from .settings import Settings

PLUGIN = "astrbot_plugin_portrait_studio"


def message_inputs(event):
    """直接使用原始消息段，为当前图和引用图分别编号；@ 来源只认平台事件。"""
    texts, pictures, mentions = [], {}, set()
    direct, quoted = 0, 0
    for part in event.get_messages():
        if isinstance(part, Plain):
            texts.append(part.text)
        elif isinstance(part, At):
            uid = str(part.qq)
            if uid != str(event.get_self_id()) and uid.isdigit():
                mentions.add("@" + uid)
                texts.append(" @" + uid + " ")
        elif isinstance(part, Image):
            direct += 1
            pictures[f"图{direct}"] = part
        elif isinstance(part, Reply):
            for child in part.chain or []:
                if isinstance(child, Image):
                    quoted += 1
                    pictures[f"引用图{quoted}"] = child
    return "".join(texts).strip(), pictures, mentions


def scope_for(event):
    """QQ 群与私聊以适配器实例隔离，用完整范围配置试用名单。"""
    group = event.get_group_id()
    return (
        f"group:{event.get_platform_id()}:{group}"
        if group
        else f"private:{event.get_platform_id()}:{event.get_sender_id()}"
    )


class PortraitStudio(Star):
    """组装宿主事件、素材库和图片节点；后台写入只开放给登录管理员。"""

    def __init__(self, context: Context):
        """注册新插件管理页接口，按需创建独立数据目录。"""
        super().__init__(context)
        self.context = context
        self.store = AssetStore(StarTools.get_data_dir(PLUGIN))
        self.settings = Settings(self.store.db)
        self.busy = asyncio.Lock()
        for path, method, fn in (
            ("state", "GET", self.state),
            ("change", "POST", self.change),
            ("preview", "GET", self.preview),
            ("settings", "POST", self.configure),
        ):
            context.register_web_api(
                f"/{PLUGIN}/{path}", fn, [method], f"影绘管理 {path}"
            )

    async def terminate(self):
        """卸载时移除仍属于当前实例的后台路由，保留其他插件及新实例的路由。"""
        routes = self.context.registered_web_apis
        routes[:] = [
            route for route in routes if getattr(route[1], "__self__", None) is not self
        ]

    async def admin_api(self, action):
        """确认面板账户归属；返回统一 envelope，阻止任意插件 API Key 写素材。"""
        dashboard = self.context.get_config().get("dashboard", {})
        if not request.username or request.username != dashboard.get("username"):
            return {"status": "error", "message": "需要 AstrBot 面板管理员登录。"}
        try:
            result = await action()
            return {"status": "ok", "data": result}
        except InputError as exc:
            return {"status": "error", "message": str(exc)}

    async def state(self):
        """读取素材列表和已脱敏的节点配置。"""

        async def read():
            """返回后台编辑视图。"""
            return {
                "assets": self.store.listing(),
                "settings": self.settings.read(masked=True),
            }

        return await self.admin_api(read)

    async def body(self):
        """校验后台提交的 JSON 对象和上传总体积。"""
        size = request.headers.get("content-length", "")
        if size.isdecimal() and int(size) > 34 * 1024 * 1024:
            raise InputError("单次上传总量过大。")
        data = await request.json()
        if not isinstance(data, dict):
            raise InputError("请求内容须为 JSON 对象。")
        return data

    async def change(self):
        """管理后台新增、编辑或按版本删除素材。"""

        async def save():
            """在后台线程完成磁盘写入与图片校验。"""
            data = await self.body()
            return await asyncio.to_thread(
                self.store.change, data, delete=data.get("delete") is True
            )

        return await self.admin_api(save)

    async def configure(self):
        """更新模型节点、默认画风、机器人角色与试用范围。"""

        async def save():
            """在独立事务中保存配置。"""
            await asyncio.to_thread(self.settings.save, await self.body())
            return True

        return await self.admin_api(save)

    async def preview(self):
        """只接受本插件生成的图片 ID，返回管理员原图或轻量缩略图预览。"""

        async def read():
            """校验图片并生成 data URL。"""
            image_id = request.query.get("id", "")
            if request.query.get("thumb", "") == "1":
                data = await asyncio.to_thread(self.store.read_thumbnail, image_id)
                mime = "image/webp"
            else:
                data = await asyncio.to_thread(self.store.read_image, image_id)
                mime = image_type(data)
            return (
                "data:"
                + mime
                + ";base64,"
                + base64.b64encode(data).decode("ascii")
            )

        return await self.admin_api(read)

    @filter.command("影绘")
    async def draw(self, event: AstrMessageEvent, prompt: GreedyStr):
        """绘制静态图并将结果发送到当前会话。"""
        await self.run(event, command="影绘")
        event.stop_event()

    @filter.command("影绘自拍")
    async def selfie(self, event: AstrMessageEvent, prompt: GreedyStr):
        """启用自拍镜头，仍按消息中指定的人物生成。"""
        await self.run(event, command="影绘自拍")
        event.stop_event()

    @filter.llm_tool(name="portrait_studio_generate")
    async def tool(self, event: AstrMessageEvent) -> str:
        """当用户明确要求出图、自拍、合照或编辑附件时调用一次。自动读取原消息的人物与图片。"""
        return await self.run(event)

    @filter.on_llm_request()
    async def scope_tool(self, event: AstrMessageEvent, req: ProviderRequest):
        """从未试用会话的本次请求中隐藏影绘，避免影响其他人格的原有绘图选择。"""
        tools = req.func_tool
        if not tools or not tools.get_tool("portrait_studio_generate"):
            return
        cfg = self.settings.read()
        allowed = cfg["groups"] if event.get_group_id() else cfg["private_users"]
        if scope_for(event) not in allowed:
            # 宿主可能复用工具集合；remove_tool 会给副本分配新的列表。
            req.func_tool = copy.copy(tools)
            req.func_tool.remove_tool("portrait_studio_generate")

    async def run(self, event, command=""):
        """统一入口负责授权、并发控制、同事件去重与向用户反馈。"""
        previous = event.get_extra("portrait_studio_receipt")
        if previous:
            return previous
        try:
            cfg = self.settings.read()
            scope = scope_for(event)
            allowed = cfg["groups"] if event.get_group_id() else cfg["private_users"]
            if scope not in allowed:
                raise InputError(
                    "此会话尚未开放影绘。管理员可在影绘管理页添加 " + scope
                )
            if self.busy.locked():
                raise InputError("影绘正在出图，请稍后重新发送。")
            async with self.busy:
                event.set_extra("portrait_studio_receipt", "影绘已受理这条消息。")
                await self._draw(event, cfg, scope, command)
            receipt = "影绘已向当前会话发图。"
        except InputError as exc:
            receipt = str(exc)
            await event.send(event.plain_result(receipt))
        except Exception as exc:
            logger.warning(f"[影绘] 本次生成中断，异常类型 {type(exc).__name__}")
            receipt = "影绘未能完成或确认发图，请查看节点状态及用量。"
            await event.send(event.plain_result(receipt))
        event.set_extra("portrait_studio_receipt", receipt)
        return receipt

    async def _draw(self, event, cfg, scope, command):
        """抽取结构化意图，核对附件与群成员后才发起可能计费的图片请求。"""
        text, images, mentions = message_inputs(event)
        if command:
            # 平台命令可能有自定义唤醒前缀，仅剥离第一处触发命令。
            text = text.split(command, 1)[-1].strip()
        forced = command == "影绘自拍"
        if not text and forced:
            text = "你的自拍"
        if not text or len(text) > 4000 or len(images) > MAX_REFS:
            raise InputError(
                "请写下绘图要求，最多 4000 字和 8 张参考图。例如「图1是A，图2是B，让他们一起自拍」。"
            )
        nodes = get_nodes(cfg)
        items = self.store.listing(scope)
        styles = [
            a["name"]
            for a in items
            if a["kind"] == "style" and norm(a["name"]) in norm(text)
        ]
        names = [
            name
            for a in items
            if a["kind"] == "person"
            for name in (a["name"], *a["aliases"])
        ]
        direct = simple_plan(text, forced, names)
        if direct is None:
            try:
                async with asyncio.timeout(45):
                    provider = await self.context.get_current_chat_provider_id(
                        event.unified_msg_origin
                    )
                    intent = await self.context.llm_generate(
                        chat_provider_id=provider,
                        system_prompt=PLANNER,
                        prompt=json.dumps(
                            dict(
                                message=text,
                                images=list(images),
                                styles=styles,
                                selfie_command=forced,
                            ),
                            ensure_ascii=False,
                        ),
                    )
                    raw_plan = intent.completion_text
            except Exception as exc:
                raise InputError(
                    "复杂绘图要求需配置 AstrBot 聊天模型。也可直接发送「生成 A 的自拍」。"
                ) from exc
        else:
            raw_plan = json.dumps(direct)
        parsed = parse_plan(raw_plan, text, images, mentions, forced)
        members = None

        async def member_id(name):
            """先使用消息自带的 @ 或本人 ID，纯昵称须在当前群唯一。"""
            nonlocal members
            if name == "我":
                return str(event.get_sender_id())
            if name in mentions:
                return name[1:]
            if not event.get_group_id():
                return ""
            if members is None:
                try:
                    async with asyncio.timeout(5):
                        group = await event.get_group()
                    members = group.members or []
                except Exception:
                    members = []
            matches = {
                str(m.user_id)
                for m in members
                if m.nickname and norm(m.nickname) == norm(name)
            }
            if len(matches) > 1:
                raise InputError(f"群内有多位「{name}」，请 @ 具体成员。")
            return next(iter(matches), "")

        async def load(key):
            """只解析事件中的附件，聊天或模型提供的任意路径均无法读取。"""
            async with asyncio.timeout(25):
                return decode_image(await images[key].convert_to_base64())

        async def recall(qq, name):
            """仅对已识别的当前群成员检索外貌来源。"""
            return await recall_appearance(self.context, event, qq, name)

        draft = await build(
            text,
            parsed,
            images,
            load,
            items,
            scope,
            self.store,
            member_id,
            recall,
            cfg["bot_name"],
            cfg["default_style"],
        )
        if draft.recap:
            await event.send(event.plain_result("本次绘图\n" + "\n".join(draft.recap)))
        async with httpx.AsyncClient(timeout=httpx.Timeout(180, connect=12)) as client:
            image = await generate(client, nodes, draft)
        result = [Image.fromBytes(image)]
        if draft.imagined:
            result.append(Plain("想象版：" + "、".join(draft.imagined)))
        await event.send(event.chain_result(result))
