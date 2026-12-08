"""在真实 AstrBot SDK 下联测管理接口、消息段、指令及工具入口。"""

import base64
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from test_workflow import BLUE, GROUP, RED


@unittest.skipUnless(importlib.util.find_spec("astrbot"), "需在 AstrBot SDK 环境运行")
class HostTest(unittest.IsolatedAsyncioTestCase):
    """真实宿主消息类型配合模拟事件，无需连接 QQ 或购买图片额度。"""

    async def asyncSetUp(self):
        """把插件数据指向临时目录，收集注册的管理接口。"""
        from astrbot_plugin_portrait_studio import main

        self.module = main
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        ctx = MagicMock()
        ctx.get_config.return_value = {"dashboard": {"username": "dashboard-owner"}}
        with patch.object(main.StarTools, "get_data_dir", return_value=self.temp.name):
            self.plugin = main.PortraitStudio(ctx)
        self.assertEqual(ctx.register_web_api.call_count, 4)
        self.event = MagicMock()
        self.event.get_group_id.return_value = "42"
        self.event.get_platform_id.return_value = "qq"
        self.event.get_sender_id.return_value = "7"
        self.event.get_self_id.return_value = "9"
        self.event.get_group = AsyncMock(return_value=SimpleNamespace(members=[]))
        self.event.unified_msg_origin = "qq:GroupMessage:42"
        extras = {}
        self.event.get_extra.side_effect = extras.get
        self.event.set_extra.side_effect = extras.__setitem__
        self.event.send = AsyncMock()
        self.event.plain_result.side_effect = lambda text: text
        self.event.chain_result.side_effect = lambda parts: parts

    async def test_command_and_tool_once(self):
        """真实图片段含当前与引用消息，发图回执和工具去重使用同一事件。"""
        m = self.module
        event = self.event
        event.get_messages.return_value = [
            m.Plain("/影绘 图1是A，引用图1是画风，生成A的自拍"),
            m.Image.fromBytes(RED),
            m.Reply(id=5, chain=[m.Image.fromBytes(BLUE)]),
        ]
        self.plugin.settings.save(
            dict(
                revision=0,
                primary_key="fake",
                primary_model="gpt-image-2",
                groups=[GROUP],
            )
        )
        ctx = self.plugin.context
        ctx.get_current_chat_provider_id = AsyncMock(return_value="offline")
        intent = dict(
            subjects=["A"], selfie=True, refs={"图1": "人物:A", "引用图1": "风格"}
        )
        ctx.llm_generate = AsyncMock(
            return_value=SimpleNamespace(completion_text=json.dumps(intent))
        )
        with patch.object(
            m, "generate", new_callable=AsyncMock, return_value=BLUE
        ) as generate:
            await self.plugin.draw(event, "")
            self.assertEqual(generate.await_count, 1)
            draft = generate.await_args.args[-1]
            self.assertEqual([b for _, b in draft.refs], [RED, BLUE])
            self.assertIn("本次绘图", event.send.await_args_list[0].args[0])
            self.assertIsInstance(event.send.await_args_list[1].args[0][0], m.Image)
            self.assertIn("发图", await self.plugin.tool(event))
            self.assertEqual(generate.await_count, 1)

    async def test_scope_and_admin(self):
        """未开放的会话永远不触发生图，管理接口校验真实面板用户名。"""
        event = self.event
        with patch.object(self.module, "generate", new_callable=AsyncMock) as generate:
            await self.plugin.selfie(event, "")
            generate.assert_not_awaited()
        self.assertIn(GROUP, event.send.await_args.args[0])
        for user, expected in [("other", "error"), ("dashboard-owner", "ok")]:
            with patch.object(self.module, "request", SimpleNamespace(username=user)):
                self.assertEqual((await self.plugin.state())["status"], expected)
        uid = self.plugin.store.change(
            dict(
                kind="person",
                scope=GROUP,
                name="Ana",
                aliases=[],
                qq="",
                description="",
                images=[{"upload": base64.b64encode(RED).decode()}],
            )
        )
        img_id = next(a for a in self.plugin.store.listing() if a["id"] == uid)["images"][0]
        with patch.object(
            self.module,
            "request",
            SimpleNamespace(username="dashboard-owner", query={"id": img_id, "thumb": "1"}),
        ):
            res = await self.plugin.preview()
            self.assertEqual(res["status"], "ok")
            self.assertTrue(res["data"].startswith("data:image/webp;base64,"))

    async def test_unload_routes(self):
        """关闭插件时只清理旧实例的四个后台接口。"""
        ctx = self.plugin.context
        foreign = ("/another", lambda: None, ["GET"], "")
        ctx.registered_web_apis = [
            call.args for call in ctx.register_web_api.call_args_list
        ] + [foreign]
        await self.plugin.terminate()
        self.assertEqual(ctx.registered_web_apis, [foreign])

    async def test_napcat_at(self):
        """真实 @ 段区分机器人与被画成员，纯文本 @ 不能伪造标识。"""
        m = self.module
        self.event.get_messages.return_value = [
            m.At(qq=9),
            m.Plain("/影绘 画"),
            m.At(qq=22),
            m.Plain("和 @99"),
        ]
        text, _, mentions = m.message_inputs(self.event)
        self.assertEqual(mentions, {"@22"})
        self.assertIn("@99", text)

    async def test_tool_visibility(self):
        """禁用范围只修改本次工具副本，随后试用群仍能看见原工具。"""
        from astrbot.core.agent.tool import FunctionTool, ToolSet

        tool = FunctionTool(
            name="portrait_studio_generate",
            description="测试",
            parameters={"type": "object"},
        )
        shared = ToolSet(tools=[tool])
        req = SimpleNamespace(func_tool=shared)
        await self.plugin.scope_tool(self.event, req)
        self.assertFalse(req.func_tool.tools)
        self.assertEqual(len(shared.tools), 1)
        self.plugin.settings.save(
            dict(
                revision=0,
                primary_key="fake",
                primary_model="gpt-image-2",
                groups=[GROUP],
            )
        )
        req.func_tool = shared
        await self.plugin.scope_tool(self.event, req)
        self.assertIs(req.func_tool, shared)
