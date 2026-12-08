"""离线覆盖人物与附件绑定、数据库隔离、记忆出处和实际 HTTP 请求。"""

import base64
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from astrbot_plugin_portrait_studio.assets import AssetStore, InputError, lookup
from astrbot_plugin_portrait_studio.drawing import (
    BOT,
    Drawing,
    build,
    parse_plan,
    simple_plan,
)
from astrbot_plugin_portrait_studio.memory import appearance, recall_appearance
from astrbot_plugin_portrait_studio.providers import generate
from astrbot_plugin_portrait_studio.settings import Settings


def png(color):
    """创建两个可辨别的微型图像，以验证真实序列化顺序。"""
    buf = io.BytesIO()
    Image.new("RGB", (2, 2), color).save(buf, format="PNG")
    return buf.getvalue()


RED, BLUE = png("red"), png("blue")
GROUP = "group:qq:42"


class ArchiveTest(unittest.TestCase):
    """验证实际 SQLite、图片文件、写入冲突及配置密钥边界。"""

    def setUp(self):
        """每个用例独占一个空目录。"""
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = AssetStore(self.temp.name)
        self.form = dict(
            kind="person",
            scope=GROUP,
            name="Ana",
            aliases=["Ａ姬"],
            qq="22",
            description="短发",
            images=[{"upload": base64.b64encode(RED).decode()}],
        )

    def test_scope_alias_order_conflict_and_delete(self):
        """私聊与其他群隔离，当前群覆盖公共别名，同范围歧义时拒绝猜测。"""
        self.store.change(self.form | {"scope": "public", "name": "公共角色"})
        self.store.change(self.form | {"scope": "private:qq:22"})
        uid = self.store.change(self.form)
        items = self.store.listing(GROUP)
        self.assertEqual(len(items), 2)
        self.assertEqual(lookup(items, GROUP, "person", "a姬")["id"], uid)
        self.assertEqual(lookup(items, GROUP, "person", "@22", "22")["id"], uid)
        old = lookup(items, GROUP, "person", "ANA")
        self.store.change(old | {"name": "Annie", "revision": 1})
        with self.assertRaises(InputError):
            self.store.change(old)
        self.store.change(self.form | {"name": "Ana2"})
        with self.assertRaisesRegex(InputError, "多个"):
            lookup(self.store.listing(GROUP), GROUP, "person", "a姬")
        self.store.change(old | {"revision": 2}, delete=True)
        self.assertFalse((self.store.images / (old["images"][0] + ".img")).exists())

    def test_failed_upload_atomic(self):
        """后续图片损坏时撤销先写入的文件和元数据。"""
        with self.assertRaises(InputError):
            self.store.change(
                self.form | {"images": self.form["images"] + [{"upload": "AAAA"}]}
            )
        self.assertEqual(self.store.listing(), [])
        self.assertEqual(list(self.store.images.iterdir()), [])

    def test_masked_settings(self):
        """新配置关闭全部会话，后台脱敏读写并校验版本。"""
        service = Settings(self.store.db)
        self.assertEqual(service.read()["groups"], [])
        service.save(
            dict(
                revision=0,
                primary_key="test-key",
                primary_model="gpt-image-2",
                groups=[GROUP],
            )
        )
        data = service.read(masked=True)
        self.assertNotIn("test-key", str(data))
        self.assertTrue(data["primary_key_set"])
        service.save(dict(revision=1, primary_key="", bot_name="Ana"))
        self.assertEqual(service.read()["primary_key"], "test-key")
        with self.assertRaises(InputError):
            service.save(dict(revision=1))

    def test_thumbnail_resize_cache_and_cleanup(self):
        """大图按比例压成轻量 WebP 缩略图并缓存，删除档案后拒绝读取旧图。"""
        big_buf = io.BytesIO()
        Image.new("RGBA", (640, 400), (80, 120, 220, 128)).save(big_buf, format="PNG")
        uid = self.store.change(
            self.form
            | {"images": [{"upload": base64.b64encode(big_buf.getvalue()).decode()}]}
        )
        item = self.store.listing(GROUP)[0]
        image_id = item["images"][0]
        thumb = self.store.read_thumbnail(image_id, size=160)
        with Image.open(io.BytesIO(thumb)) as img:
            self.assertEqual(img.format, "WEBP")
            self.assertLessEqual(max(img.size), 160)
        self.assertIs(self.store.read_thumbnail(image_id, size=160), thumb)
        self.store.change({"id": uid, "revision": item["revision"]}, delete=True)
        with self.assertRaises(InputError):
            self.store.read_thumbnail(image_id)


class DrawingTest(unittest.IsolatedAsyncioTestCase):
    """覆盖指令、语言模型参数校验、优先级与肖像兜底。"""

    def test_common_selfies(self):
        """同一个自拍词分别指机器人、指定人物与多人。"""
        for text, expected in [
            ("发张你的自拍", [BOT]),
            ("生成 A 的自拍", ["A"]),
            ("生成A和B的自拍", ["A", "B"]),
        ]:
            parsed = parse_plan(json.dumps(simple_plan(text)), text, [], set())
            self.assertEqual(parsed[:3], (expected, {}, True))
        text = "A 和 B"
        self.assertEqual(
            parse_plan(json.dumps(simple_plan(text, True)), text, [], set(), True)[0],
            ["A", "B"],
        )

    def test_missing_swapped_conflicting_and_spoofed(self):
        """编号缺失、图片调换、重复用途和伪造 @ 都必须在生成前报错。"""
        plan = dict(subjects=["A", "B"], refs={"图1": "人物:B", "图2": "人物:A"})
        for text, keys in [
            ("图1是A，图2是B", ["图1"]),
            ("图1是A，图2是B", ["图1", "图2"]),
            ("图1是B，图1是A，图2是A", ["图1", "图2"]),
        ]:
            with self.assertRaises(InputError):
                parse_plan(json.dumps(plan), text, keys, [])
        with self.assertRaises(InputError):
            parse_plan('{"subjects":["@123"]}', "画@123", [], set())

    async def test_temporary_and_saved(self):
        """将本次人物图、引用风格图和已建档人物混用，标明想象人物。"""
        text = "图1是A，引用图1是画风，请画 A、D 和 C，使用水彩"
        keys = {"引用图1": BLUE, "图1": RED}
        raw = dict(
            subjects=["A", "D", "C"],
            refs={"图1": "人物:A", "引用图1": "风格"},
            style="水彩",
        )
        parsed = parse_plan(json.dumps(raw), text, keys, set())
        asset = dict(
            scope=GROUP,
            kind="person",
            name="D",
            aliases=[],
            qq="",
            images=["d"],
            description="黑框眼镜",
        )
        draft = await build(
            text,
            parsed,
            keys,
            AsyncMock(side_effect=keys.__getitem__),
            [asset],
            GROUP,
            SimpleNamespace(read_image=lambda key: RED),
            AsyncMock(return_value=""),
            AsyncMock(),
            "",
            "油画",
        )
        self.assertEqual([img for _, img in draft.refs], [BLUE, RED, RED])
        self.assertIn("黑框眼镜", draft.prompt)
        self.assertIn("指定画风", draft.prompt)
        self.assertNotIn("默认画风", draft.prompt)
        self.assertEqual(draft.imagined, ["C"])

    async def test_edit_and_existing_character(self):
        """底图优先上传，另一张只作画风；档案也可与单张风格图配合。"""
        keys = {"图1": BLUE, "图2": RED}
        text = "把图2改成图1的风格"
        p = parse_plan(json.dumps(simple_plan(text)), text, keys, set())
        draft = await build(
            text,
            p,
            keys,
            AsyncMock(side_effect=keys.__getitem__),
            [],
            GROUP,
            None,
            None,
            None,
            "",
            "",
        )
        self.assertEqual(draft.refs[0][1], RED)
        self.assertIn("输入图1 = 图2（底图）", draft.prompt)
        text = "用图1的画风画已建档的 D"
        p = parse_plan(json.dumps(simple_plan(text)), text, ["图1"], set())
        self.assertEqual(p[:2], (["D"], {"图1": "风格"}))

    async def test_missing_binary_and_memory(self):
        """遇到读取失败直接终止；未建档 @ 成员走已确认的群内来源。"""
        text = "画@42"
        parsed = parse_plan('{"subjects":["@42"]}', text, {}, {"@42"})
        recall = AsyncMock(return_value="银色短发")
        draft = await build(
            text,
            parsed,
            {},
            None,
            [],
            GROUP,
            None,
            AsyncMock(return_value="42"),
            recall,
            "",
            "水彩",
        )
        self.assertIn("银色短发", draft.prompt)
        self.assertFalse(draft.imagined)
        parsed = parse_plan('{"refs":{"图1":"底图"}}', "编辑图1", ["图1"], set())
        with self.assertRaisesRegex(InputError, "图1读取失败"):
            await build(
                "编辑图1",
                parsed,
                ["图1"],
                AsyncMock(side_effect=OSError),
                [],
                GROUP,
                None,
                None,
                None,
                "",
                "",
            )


class MemoryTest(unittest.IsolatedAsyncioTestCase):
    """确保记忆内容必须可追溯到同一群、同一账号以及原始自述。"""

    async def test_source_and_scope(self):
        """混合来源只使用本人确定的外貌词，拒绝全局作用域。"""
        origin = "qq:GroupMessage:42"
        row = dict(
            role="user",
            session_id=origin,
            group_id=42,
            sender_id=7,
            content="我戴黑框眼镜。我留着长发。",
        )
        rows = [
            row,
            row | {"sender_id": 8, "content": "我是圆脸"},
            row | {"session_id": "qq:FriendMessage:7", "content": "我有蓝色眼睛"},
            row | {"content": "我朋友是圆脸。我没有绿色眼睛。"},
        ]
        self.assertEqual(appearance(rows, origin, "42", "7"), ["黑框眼镜", "长发"])
        hit = SimpleNamespace(
            doc_id=1, metadata={"session_id": origin, "has_source": True}
        )
        engine = SimpleNamespace(
            search_memories=AsyncMock(return_value=[hit]),
            get_memory_source=AsyncMock(return_value=rows),
        )
        plugin = SimpleNamespace(
            config_manager={}, initializer=SimpleNamespace(memory_engine=engine)
        )
        context = MagicMock()
        context.get_registered_star.return_value = SimpleNamespace(
            star_cls=plugin, activated=True
        )
        event = SimpleNamespace(unified_msg_origin=origin, get_group_id=lambda: "42")
        api = MagicMock()
        access = SimpleNamespace(
            allowed=True, scope=origin, channel_scope=None, recall_persona_id="p"
        )
        api.resolve_event_memory_access = AsyncMock(return_value=access)
        with patch(
            "astrbot_plugin_portrait_studio.memory.importlib.import_module",
            return_value=api,
        ):
            self.assertEqual(
                await recall_appearance(context, event, "7", "A"), "黑框眼镜、长发"
            )
            access.scope = "livingmemory:global"
            self.assertEqual(await recall_appearance(context, event, "7", "A"), "")
        self.assertEqual(engine.search_memories.await_count, 1)


class TransportTest(unittest.IsolatedAsyncioTestCase):
    """通过 HTTPX 内存传输模拟两个官方节点；断言真实序列化后的请求。"""

    async def test_openai_edits_then_gemini(self):
        """仅限流时切备用，两个协议均能保留图片顺序与比例。"""
        requests = []

        def respond(req):
            """检查已编码的表单或 JSON 并返回无网络响应。"""
            requests.append(req)
            if len(requests) == 1:
                self.assertTrue(req.url.path.endswith("/edits"))
                self.assertEqual(req.content.count(b'name="image[]"'), 2)
                self.assertLess(req.content.index(RED), req.content.index(BLUE))
                self.assertNotIn(b"aspect_ratio", req.content)
                self.assertIn(b"1024x1024", req.content)
                return httpx.Response(429)
            body = json.loads(req.content)
            self.assertEqual(
                body["generationConfig"]["imageConfig"]["aspectRatio"], "1:1"
            )
            parts = body["contents"][0]["parts"]
            self.assertEqual(
                [
                    base64.b64decode(p["inlineData"]["data"])
                    for p in parts
                    if "inlineData" in p
                ],
                [RED, BLUE],
            )
            return httpx.Response(
                200, json={"candidates": [{"content": {"parts": [parts[-1]]}}]}
            )

        draft = Drawing("合照", "1:1", [("image/png", RED), ("image/png", BLUE)])
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await generate(
                client,
                [("openai", "gpt-image-2", "k1"), ("gemini", "fake", "k2")],
                draft,
            )
        self.assertEqual(result, BLUE)

    async def test_generation_and_no_replay(self):
        """无参考图时走 generations；参数错误、网络超时均只提交一次。"""
        for mode in ("ok", "400", "timeout"):
            seen = []

            def respond(req):
                """模拟成功、参数错误及受理状态不明三种情况。"""
                seen.append(req.url.path)
                self.assertEqual(json.loads(req.content)["size"], "1024x1536")
                if mode == "timeout":
                    raise httpx.ReadTimeout("fake", request=req)
                if mode == "400":
                    return httpx.Response(400)
                return httpx.Response(
                    200, json={"data": [{"b64_json": base64.b64encode(RED).decode()}]}
                )

            async with httpx.AsyncClient(
                transport=httpx.MockTransport(respond)
            ) as client:
                run = generate(
                    client, [("openai", "gpt-image-2", "k")] * 2, Drawing("画山", "2:3")
                )
                if mode == "ok":
                    self.assertEqual(await run, RED)
                else:
                    with self.assertRaises(InputError):
                        await run
            self.assertEqual(seen, ["/v1/images/generations"])
