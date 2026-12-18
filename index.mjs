// AGH 社区插件：视觉工具集（上游 vision-toolkit 的 AGH 转换）。
//
// 上游把上游 CLI（agent-vision-toolkit 的 bin/ 与 skills/vision-tools/scripts/）
// 包成宿主原生工具，并注册 vision-skills 技能做按需暴露。本插件保留同样的
// 工具语义，改由社区插件可用的 ctx.tools / ctx.skills 面表达：
//   - 十个工具直接调用随包附带的 Python CLI（vendor/agent-vision-toolkit）；
//   - 看图类工具（glance / ground / detect / trace / 长截图 OCR）需要
//     VISION_BASE_URL、VISION_API_KEY、VISION_MODEL 三个环境变量；
//   - 本地工具（裁剪、像素对比、取色、前景提取、HTML 截图）离线运行；
//   - 上游的 Web 设置面板、附件粘贴接管、逐 Agent 渐进暴露依赖宿主客户端
//     与 agent/session 内部面，不在社区插件可表达范围内，故以技能说明与
//     可读错误替代。
//
// 任何失败都以 { content: [{ type: 'text', text }], isError: true } 返回可读
// 的修复步骤，绝不抛出未捕获异常。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const TOOLKIT = path.join(here, 'vendor', 'agent-vision-toolkit')
const SCRIPTS = path.join(TOOLKIT, 'skills', 'vision-tools', 'scripts')
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
const DEFAULT_TIMEOUT_MS = 300_000

/** 远端视觉模型调用：跨系统取结果，写入本地归档，非本地只读。 */
const REMOTE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
}

/** 本地图像处理：不触网，但可能写出新文件，因此不算只读。 */
const LOCAL_WRITE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const REGION_NOTE = '像素框，四个整数 X1,Y1,X2,Y2，例如 "100,50,400,300"；坐标基于被分析图片的像素尺寸。'
const PATH_NOTE = '相对路径按当前工作目录解析；把宿主工作区与模型工作区分开时，用 AGH_VISION_WORKSPACE 指定工作区根目录，或直接传绝对路径。'

function opt(type, extra = {}) {
  return { [Kind]: type, [Optional]: 'Optional', type, ...extra }
}

function str(description) {
  return { [Kind]: 'String', type: 'string', description }
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

/**
 * 工作区根目录：只认调用方显式配置的位置，绝不遍历 HOME、AGH_HOME 或临时目录。
 * 宿主进程的 cwd 与模型写入文件的工作区常常不是同一个目录，因此允许用户通过
 * `AGH_VISION_WORKSPACE`（环境变量或 `agh plugins config set` 的同名键）显式声明
 * 一个工作区根目录；除此之外不做任何隐式搜索，也不按文件名回溯定位。
 */
function workspaceRoots() {
  const roots = [process.cwd()]
  for (const name of ['AGH_VISION_WORKSPACE', 'AGH_WORKSPACE', 'AGH_WORKDIR']) {
    const value = pluginEnv[name] || process.env[name]
    if (typeof value !== 'string' || value.trim() === '') continue
    const absolute = path.resolve(process.cwd(), expandHome(value.trim()))
    if (!roots.includes(absolute)) roots.push(absolute)
  }
  return roots
}

function expandHome(value) {
  if (!value.startsWith('~/')) return value
  const home = os.homedir()
  return home ? path.join(home, value.slice(2)) : value
}

function isInside(child, parent) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * 输入路径解析：绝对路径原样使用；相对路径按 cwd 解析，未命中时只在显式配置的
 * 工作区根目录下按同一相对路径查找一次。不做递归或按文件名的搜索，因此不会
 * 读取 AGH_HOME、~/.agh 或任意的用户私有文件。
 */
function resolveInput(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少文件路径参数。')
  }
  const expanded = expandHome(value.trim())
  if (path.isAbsolute(expanded)) return expanded
  for (const root of workspaceRoots()) {
    const candidate = path.join(root, expanded)
    if (existsSync(candidate)) return candidate
  }
  const fallback = path.resolve(process.cwd(), expanded)
  if (existsSync(fallback)) return fallback
  throw new Error(
    `找不到文件：${fallback}。请传绝对路径，或用 AGH_VISION_WORKSPACE 指定工作区根目录后重试。`,
  )
}

/**
 * 输出路径解析：相对路径一律落在 cwd 之内，且不因同名文件已存在而改写到别处，
 * 避免覆盖工作区之外的任何文件；越出 cwd 的相对路径直接拒绝。
 */
function resolveOutput(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('缺少输出路径参数。')
  }
  const expanded = expandHome(value.trim())
  if (path.isAbsolute(expanded)) return expanded
  const roots = workspaceRoots()
  const base = roots[0]
  const target = path.resolve(base, expanded)
  if (!isInside(target, base)) {
    throw new Error(`输出路径必须位于工作区内：${target} 不在 ${base} 之内。`)
  }
  return target
}

/** 选中解释器：优先 AGH_VISION_PYTHON，其次 python3 / python。 */
function pythonBin() {
  return process.env.AGH_VISION_PYTHON || process.env.PYTHON || 'python3'
}

/** 插件配置（`agh plugins config set`）里的视觉模型参数，按环境变量语义注入子进程。 */
const CONFIG_ENV_KEYS = /^(VISION_|AGH_VISION_)[A-Z0-9_]+$/
let pluginEnv = {}

function collectConfigEnv(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return
  for (const [key, value] of Object.entries(config)) {
    if (!CONFIG_ENV_KEYS.test(key)) continue
    if (value === null || value === undefined) continue
    if (typeof value === 'object') continue
    pluginEnv[key] = String(value)
  }
}

function childEnv() {
  return { ...process.env, ...pluginEnv }
}

function runCli(scriptPath, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(pythonBin(), [scriptPath, ...args], {
        cwd: process.cwd(),
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, output: `无法启动 Python 解释器（${pythonBin()}）：${error.message}` })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已退出。
      }
      finish({ ok: false, output: `调用超时（${timeoutMs} ms）。可用 AGH_VISION_TIMEOUT_MS 调大预算。` })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      const hint = error.code === 'ENOENT'
        ? `未找到 Python 解释器 ${pythonBin()}。请安装 Python 3.10+，或设置 AGH_VISION_PYTHON 指向可执行文件。`
        : `调用失败：${error.message}`
      finish({ ok: false, output: hint })
    })
    child.on('close', (code) => {
      const body = stdout.trim()
      if (code === 0) {
        finish({ ok: true, output: body === '' ? '（命令完成，无标准输出）' : body })
        return
      }
      const detail = stderr.trim() || body
      const visionHint = /Missing config|VISION_/.test(detail)
        ? '\n\n视觉模型尚未配置：请设置 VISION_BASE_URL（如 https://api.openai.com/v1）、VISION_API_KEY、VISION_MODEL，或把这三项写入 ~/.config/agent-vision-toolkit/env。'
        : ''
      finish({ ok: false, output: `命令以退出码 ${code} 结束。\n${detail === '' ? '（无错误输出）' : detail}${visionHint}` })
    })
  })
}

async function invoke(scriptPath, args, meta) {
  const timed = Number.parseInt(process.env.AGH_VISION_TIMEOUT_MS || '', 10)
  const timeoutMs = Number.isFinite(timed) && timed > 0 ? timed : DEFAULT_TIMEOUT_MS
  const result = await runCli(scriptPath, args, { timeoutMs })
  if (result.ok) return text(result.output)
  return failure(`[${meta}] 失败：${result.output}`)
}

function withRegion(description) {
  return opt('String', { description })
}

const tools = [
  {
    name: 'vision_glance',
    label: 'vision_glance',
    description: '用视觉模型看图并回答：这是什么、图里写了什么。传 -q 提问，或传 ocr 转写全部可见文字。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      query: opt('String', { description: '针对图片的问题；与 ocr 二选一。' }),
      ocr: opt('Boolean', { description: '为 true 时逐字转写全部可见文字。' }),
      region: withRegion(REGION_NOTE),
    }, ['image']),
    meta: REMOTE_META,
    build(args) {
      const argv = [resolveInput(args.image)]
      if (args.query) argv.push('-q', String(args.query))
      else if (args.ocr === true) argv.push('--ocr')
      if (args.region) argv.push('--region', String(args.region))
      return [path.join(TOOLKIT, 'bin', 'glance'), argv]
    },
  },
  {
    name: 'vision_ground',
    label: 'vision_ground',
    description: '在图片里定位一个可命名的目标，返回像素包围盒。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      target: str('要定位的目标描述，例如“登录按钮”。'),
      region: withRegion(REGION_NOTE),
    }, ['image', 'target']),
    meta: REMOTE_META,
    build(args) {
      const argv = [resolveInput(args.image), String(args.target)]
      if (args.region) argv.push('--region', String(args.region))
      return [path.join(TOOLKIT, 'bin', 'ground'), argv]
    },
  },
  {
    name: 'vision_detect',
    label: 'vision_detect',
    description: '枚举图片中某一类的全部实例，返回每个实例的标签与像素包围盒。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      category: opt('String', { description: '要枚举的类别，例如“图标”。省略时由模型自行盘点。' }),
      region: withRegion(REGION_NOTE),
    }, ['image']),
    meta: REMOTE_META,
    build(args) {
      const argv = [resolveInput(args.image)]
      if (args.category) argv.push(String(args.category))
      if (args.region) argv.push('--region', String(args.region))
      return [path.join(TOOLKIT, 'bin', 'detect'), argv]
    },
  },
  {
    name: 'vision_trace',
    label: 'vision_trace',
    description: '从真实像素推导一个区域的精确形状、尺寸与偏移，可输出 SVG。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      region: withRegion(REGION_NOTE),
      output: opt('String', { description: 'SVG 输出路径；省略则打印到标准输出。' }),
      polygon: opt('Boolean', { description: '为 true 时输出多边形描摹。' }),
      color: opt('Boolean', { description: '为 true 时保留描摹颜色。' }),
    }, ['image']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const argv = [resolveInput(args.image)]
      if (args.region) argv.push('--region', String(args.region))
      if (args.polygon === true) argv.push('--polygon')
      if (args.color === true) argv.push('--color')
      if (args.output) argv.push('-o', resolveOutput(args.output))
      return [path.join(TOOLKIT, 'bin', 'trace'), argv]
    },
  },
  {
    name: 'vision_crop',
    label: 'vision_crop',
    description: '按像素框从图片裁出独立文件。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      region: { [Kind]: 'String', type: 'string', description: REGION_NOTE },
      output: opt('String', { description: '输出图片路径。' }),
      scale: opt('Integer', { description: '放大倍数，默认 1。', minimum: 1 }),
    }, ['image', 'region']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const argv = [resolveInput(args.image), '--region', String(args.region)]
      if (args.output) argv.push('-o', resolveOutput(args.output))
      if (Number.isInteger(args.scale) && args.scale > 1) argv.push('--scale', String(args.scale))
      return [path.join(TOOLKIT, 'bin', 'crop'), argv]
    },
  },
  {
    name: 'vision_pixel_diff',
    label: 'vision_pixel_diff',
    description: '对比参考图与重建图，报告差异最明显的区域，可输出差异热力图。',
    parameters: objectSchema({
      original: str(`参考图路径。${PATH_NOTE}`),
      rebuilt: str(`重建/渲染结果路径。${PATH_NOTE}`),
      grid: opt('Integer', { description: '切分为 grid×grid 网格，默认 6。', minimum: 1 }),
      top: opt('Integer', { description: '输出最差区域数量，默认 5。', minimum: 1 }),
      output: opt('String', { description: '差异热力图输出路径。' }),
    }, ['original', 'rebuilt']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const argv = [resolveInput(args.original), resolveInput(args.rebuilt)]
      if (Number.isInteger(args.grid)) argv.push('--grid', String(args.grid))
      if (Number.isInteger(args.top)) argv.push('--top', String(args.top))
      if (args.output) argv.push('-o', resolveOutput(args.output))
      return [path.join(SCRIPTS, 'pixel_diff.py'), argv]
    },
  },
  {
    name: 'vision_dominant_colors',
    label: 'vision_dominant_colors',
    description: '统计区域的主色与调色板，并给出与候选色最接近的取值。',
    parameters: objectSchema({
      image: str(`图片路径。${PATH_NOTE}`),
      region: withRegion(REGION_NOTE),
      candidates: opt('String', { description: '逗号分隔的候选颜色列表，如 "#ffffff,#1f2937"。' }),
      top: opt('Integer', { description: '显示的显著色簇数量，默认 5。', minimum: 1 }),
    }, ['image']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const argv = [resolveInput(args.image)]
      if (args.region) argv.push('--region', String(args.region))
      if (args.candidates) argv.push('--candidates', String(args.candidates))
      if (Number.isInteger(args.top)) argv.push('--top', String(args.top))
      return [path.join(SCRIPTS, 'dominant_colors.py'), argv]
    },
  },
  {
    name: 'vision_long_screenshot_ocr',
    label: 'vision_long_screenshot_ocr',
    description: '对长截图、滚动页面或聊天记录分块 OCR 并合并为 Markdown。',
    parameters: objectSchema({
      input: str(`长截图路径。${PATH_NOTE}`),
      output: opt('String', { description: '合并后的 Markdown 输出路径。' }),
      prompt: opt('String', { description: '附加的 OCR 要求。' }),
    }, ['input']),
    meta: REMOTE_META,
    build(args) {
      const argv = [resolveInput(args.input)]
      if (args.output) argv.push('-o', resolveOutput(args.output))
      if (args.prompt) argv.push('--prompt', String(args.prompt))
      return [path.join(SCRIPTS, 'long_screenshot_ocr.py'), argv]
    },
  },
  {
    name: 'vision_extract_foreground',
    label: 'vision_extract_foreground',
    description: '把图标或标志的前景提取为透明 PNG，可指定区域或自动识别。',
    parameters: objectSchema({
      image: {
        [Kind]: 'Array',
        type: 'array',
        items: { [Kind]: 'String', type: 'string' },
        description: `一张或多张截图路径。${PATH_NOTE}`,
      },
      region: withRegion(REGION_NOTE),
      output: opt('String', { description: '输出 PNG 路径。' }),
      mode: opt('String', { description: '前景判定模式：color（默认）或 dark。', enum: ['color', 'dark'] }),
    }, ['image']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const list = Array.isArray(args.image) ? args.image : [args.image]
      const argv = list.map((item) => resolveInput(item))
      if (args.region) argv.push('--region', String(args.region))
      if (args.output) argv.push('-o', resolveOutput(args.output))
      if (args.mode) argv.push('--mode', String(args.mode))
      return [path.join(SCRIPTS, 'extract_fg.py'), argv]
    },
  },
  {
    name: 'vision_html_screenshot',
    label: 'vision_html_screenshot',
    description: '把本地 HTML 文件渲染为 PNG 截图，可设置视口、缩放与整页截取。',
    parameters: objectSchema({
      source: str(`本地 .html 文件路径或 http(s) URL。${PATH_NOTE}`),
      output: opt('String', { description: '输出 PNG 路径，默认在源文件旁生成同名 png。' }),
      width: opt('Integer', { description: '视口宽度（CSS 像素），默认 1280。', minimum: 1 }),
      height: opt('Integer', { description: '视口高度（CSS 像素），默认 800。', minimum: 1 }),
      fullPage: opt('Boolean', { description: '为 true 时截取整页。' }),
    }, ['source']),
    meta: LOCAL_WRITE_META,
    build(args) {
      const source = /^https?:\/\//i.test(String(args.source)) ? String(args.source) : resolveInput(args.source)
      const argv = [source]
      if (args.output) argv.push('-o', resolveOutput(args.output))
      if (Number.isInteger(args.width)) argv.push('--width', String(args.width))
      if (Number.isInteger(args.height)) argv.push('--height', String(args.height))
      if (args.fullPage === true) argv.push('--full-page')
      return [path.join(SCRIPTS, 'html_shot.py'), argv]
    },
  },
]

const SKILL_DESCRIPTION = '把截图或设计图还原为 UI（网页、应用界面或组件），也支持图片问答、长截图 OCR、元素定位与盘点、裁剪、前景提取、像素对比、取色、SVG 描摹和 HTML 转截图。当任务涉及图片理解、UI 还原、视觉回归、像素坐标、基于截图的 GUI 操作、可复用图片/SVG 素材、图表还原或长截图 OCR 时使用。'

/** 插件入口：注册视觉工具与 vision-skills 技能。 */
export const main = {
  name: '@anionex/agh-vision-toolkit',
  inject: ['tools', 'skills'],
  apply,
}

export default main

async function apply(ctx, config) {
  // 宿主把 `agh plugins config set` 的结果作为 apply 的第二个参数传入；
  // 插件上下文是严格代理，访问未声明的 ctx.config 会抛错，故只读该参数。
  try {
    collectConfigEnv(config)
  } catch {
    // 配置不可读时回退到 process.env。
  }
  const disposers = []
  try {
    for (const tool of tools) {
      disposers.push(ctx.tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        meta: { ...tool.meta },
        async execute(args) {
          const input = args !== null && typeof args === 'object' ? args : {}
          try {
            const [scriptPath, argv] = tool.build(input)
            return await invoke(scriptPath, argv, tool.label)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return failure(`[${tool.label}] 参数处理失败：${message}`)
          }
        },
      }))
    }
    disposers.push(ctx.skills.register({
      name: 'vision-skills',
      description: SKILL_DESCRIPTION,
      body: SKILL_BODY,
    }))
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 清理失败不掩盖原始错误。
      }
    }
    throw error
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载时忽略单个注册器的失败。
      }
    }
  }
}
