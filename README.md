# 视觉工具集（AGH 插件）

把上游 `agent-vision-toolkit` 的十个命令行能力封装成 AGH 工具，并附带 `vision-skills` 技能说明该选哪个工具。

## 工具

| 工具 | 作用 | 需要视觉模型 |
|---|---|---|
| `vision_glance` | 看图并回答问题，或逐字转写全部可见文字 | 是 |
| `vision_ground` | 定位一个可命名的目标，返回像素包围盒 | 是 |
| `vision_detect` | 枚举某一类的全部实例 | 是 |
| `vision_trace` | 从真实像素推导形状、尺寸、偏移，可输出 SVG | 否（本地） |
| `vision_crop` | 按像素框裁出独立图片文件 | 否 |
| `vision_pixel_diff` | 对比两张图并报告最差区域，可出热力图 | 否 |
| `vision_dominant_colors` | 区域主色与调色板匹配 | 否 |
| `vision_long_screenshot_ocr` | 长截图分块 OCR 并合并为 Markdown | 是 |
| `vision_extract_foreground` | 前景提取为透明 PNG | 否 |
| `vision_html_screenshot` | 本地 HTML 渲染为 PNG | 否 |

本地工具在分块 OCR 内部仍会调用 `vision_glance`，因此长截图 OCR 属于看图类。

## 配置

```sh
export VISION_BASE_URL="https://api.openai.com/v1"
export VISION_API_KEY="sk-..."
export VISION_MODEL="gpt-4.1-mini"
```

三者也可写入 `~/.config/agent-vision-toolkit/env` 或工作目录的 `.env`。未配置时看图类工具返回可读的修复步骤，而不是抛错。

可选环境变量：

- `AGH_VISION_PYTHON`：Python 解释器路径（默认 `python3`，需 3.10+）。
- `AGH_VISION_WORKSPACE`：工作区根目录。相对路径按当前工作目录解析，未命中时只在该目录下按同一相对路径查找一次；插件从不遍历 `~`、`AGH_HOME` 或临时目录按文件名回溯。输出路径的相对路径始终落在工作区内。
- `AGH_VISION_TIMEOUT_MS`：单次调用超时（默认 300000 毫秒）。

## 与上游的差异

上游包另带 Web 设置面板、附件粘贴接管、按 Agent 渐进暴露工具、以及存储历史持久化。这些依赖宿主客户端的 UI、agent 与 session 内部面，社区插件无法表达，故本插件：

- 十个工具在插件加载后即对模型可见，不再按技能加载渐进暴露；
- 工具名保持 `vision_*` 语义，参数收敛为各 CLI 的核心选项；
- 失败一律返回 `isError` 的可读文本，包含修复步骤。

## 许可

MIT。随包的 `vendor/agent-vision-toolkit` 来自上游 MIT 项目。
