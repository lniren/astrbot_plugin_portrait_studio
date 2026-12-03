"""官方图片节点适配器。认证字段、尺寸和参考图编码在此转换。"""

import base64
import re

import httpx

from .assets import InputError, decode_image, image_type

OPENAI = "https://api.openai.com/v1/images/"
GEMINI = "https://generativelanguage.googleapis.com/v1beta/models/"
SIZES = {"1:1": "1024x1024", "2:3": "1024x1536", "3:2": "1536x1024"}
WIDE_SIZES = {
    "3:4": "960x1280",
    "4:3": "1280x960",
    "9:16": "864x1536",
    "16:9": "1536x864",
}


class RetryNode(Exception):
    """节点明确限流或暂时不可用，可以尝试一次配置好的备用节点。"""


def get_nodes(config):
    """按优先序读取完整节点；配置缺失时在发送前说明。"""
    nodes = []
    for prefix in ("primary", "backup"):
        kind = config.get(prefix + "_kind", "openai" if prefix == "primary" else "off")
        if kind == "off" and prefix == "backup":
            continue
        key = config.get(prefix + "_key", "").strip()
        model = config.get(prefix + "_model", "").strip()
        if (
            kind not in ("openai", "gemini")
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,160}", model)
            or not key
        ):
            raise InputError("请在影绘管理页填写有效的节点类型、模型名和 API Key。")
        nodes.append((kind, model, key))
    return nodes


async def generate(client, nodes, draft):
    """仅收到明确可切换的 HTTP 状态才走备用，未知受理状态禁止自动重发。"""
    for kind, model, key in nodes:
        try:
            if kind == "openai":
                response = await openai_request(client, model, key, draft)
            else:
                response = await gemini_request(client, model, key, draft)
            if response.status_code in (429, 503):
                raise RetryNode()
            if not response.is_success:
                raise InputError(
                    f"{kind} 返回 HTTP {response.status_code}，请核对模型、额度及图片参数。"
                )
            payload = response.json()
            if kind == "openai":
                encoded = payload["data"][0]["b64_json"]
            else:
                parts = payload["candidates"][0]["content"]["parts"]
                encoded = next(
                    (
                        p["inlineData"]["data"]
                        for p in parts
                        if "inlineData" in p and not p.get("thought")
                    ),
                    None,
                )
            if not encoded:
                raise InputError(
                    "节点未返回可用图片，请检查模型是否支持生图或修改提示词。"
                )
            image = decode_image(encoded, 32 * 1024 * 1024)
            image_type(image, limit=32 * 1024 * 1024)
            return image
        except RetryNode:
            continue
        except httpx.RequestError as exc:
            raise InputError(
                "与生图节点的连接中断，请先核对用量；本次已停止重发。"
            ) from exc
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            if isinstance(exc, InputError):
                raise
            raise InputError("模型响应缺少可用的图片数据。") from exc
    raise InputError("已配置的生图节点均限流或暂时不可用。")


async def openai_request(client, model, key, draft):
    """无图时用 generations；多图编辑按数组顺序提交，通过 size 表示比例。"""
    sizes = SIZES | WIDE_SIZES if model.startswith("gpt-image-2") else SIZES
    if draft.ratio and draft.ratio not in sizes:
        raise InputError("此 OpenAI 模型请使用 1:1、2:3 或 3:2。")
    body = {
        "model": model,
        "prompt": draft.prompt,
        "size": sizes.get(draft.ratio, "auto"),
    }
    headers = {"Authorization": "Bearer " + key}
    if not draft.refs:
        return await client.post(OPENAI + "generations", json=body, headers=headers)
    files = [
        ("image[]", (f"ref-{i}.{mime.split('/')[-1]}", data, mime))
        for i, (mime, data) in enumerate(draft.refs, 1)
    ]
    return await client.post(OPENAI + "edits", data=body, files=files, headers=headers)


async def gemini_request(client, model, key, draft):
    """文字标签与原生图片 parts 配对；仅向 Gemini 发送 imageConfig。"""
    parts = [{"text": draft.prompt}]
    for i, (mime, data) in enumerate(draft.refs, 1):
        parts.extend(
            [
                {"text": f"输入图{i}"},
                {
                    "inlineData": {
                        "mimeType": mime,
                        "data": base64.b64encode(data).decode("ascii"),
                    }
                },
            ]
        )
    config = {"responseModalities": ["TEXT", "IMAGE"]}
    if draft.ratio:
        config["imageConfig"] = {"aspectRatio": draft.ratio}
    return await client.post(
        GEMINI + model + ":generateContent",
        headers={"x-goog-api-key": key},
        json={
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": config,
        },
    )
