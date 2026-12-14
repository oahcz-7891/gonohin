// 思考强度（thinking）供应商适配层
// 各家的参数名/取值/默认行为都不同，这里做统一：
//   - 用户视角只有一套档位（off/low/medium/high/max），默认 off
//   - 依据 baseURL 识别供应商，翻译时把档位映射成该供应商认识的请求体字段
//   - 档位不随所选模型变化，原样透传，由服务端按官方映射兜底
//     （如 DeepSeek/Qwen4 的 medium→high、Qwen3.8 的 high/max→xhigh）
//
// 注意：各家「强度档位」并不完全等价；
//   Kimi K3 / OpenAI / OpenCode Go 没有真正的「关闭」，off 落到最低档 low。

/** 统一档位（设置页的下拉都用这一套） */
export const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max']

const LEVEL_LABELS = { off: '关闭', low: '低', medium: '中', high: '高', max: '最高' }

// 识别供应商（按 baseURL 关键字，找不到时按通用 OpenAI 兼容处理）
export function detectProvider(baseURL) {
  const b = (baseURL || '').toLowerCase()
  if (b.includes('deepseek')) return 'deepseek'
  if (b.includes('aliyuncs') || b.includes('dashscope')) return 'qwen'
  if (b.includes('moonshot') || b.includes('kimi')) return 'kimi'
  if (b.includes('bigmodel')) return 'glm'
  if (b.includes('opencode')) return 'opencode'
  if (b.includes('openai')) return 'openai'
  return 'generic'
}

// 各供应商：档位 → 请求体字段 的映射 + 设置页说明
// map 返回 null 表示「不传思考参数」（未知档位时兜底，跟随模型默认）。
export const PROVIDER_THINKING = {
  deepseek: {
    label: 'DeepSeek',
    // 思考需显式开启；强度原样透传，服务端把 medium 映射为 high
    map: {
      off: { thinking: { type: 'disabled' } },
      low: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
      medium: { thinking: { type: 'enabled' }, reasoning_effort: 'medium' },
      high: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
      max: { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
    },
    hint: '思考内容不计入译文，只影响速度与 token 消耗；DeepSeek 服务端把「中」按「高」处理。',
  },
  qwen: {
    label: '通义千问',
    // enable_thinking 开关 + reasoning_effort 强度
    map: {
      off: { enable_thinking: false },
      low: { enable_thinking: true, reasoning_effort: 'low' },
      medium: { enable_thinking: true, reasoning_effort: 'medium' },
      high: { enable_thinking: true, reasoning_effort: 'high' },
      max: { enable_thinking: true, reasoning_effort: 'max' },
    },
    hint: '通义用 enable_thinking 开关 + reasoning_effort 调强度；Qwen3.8 把「高/最高」按 xhigh 处理。',
  },
  kimi: {
    label: 'Kimi',
    // K3 系列不支持 thinking 参数，只认 reasoning_effort；关不掉思考，off 落到 low
    map: {
      off: { reasoning_effort: 'low' },
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      max: { reasoning_effort: 'max' },
    },
    hint: 'Kimi K3 始终思考、无法关闭，「关闭」按最低档 low 发送；老模型用 thinking 对象开关。',
  },
  glm: {
    label: '智谱 GLM',
    map: {
      off: { thinking: { type: 'disabled' } },
      low: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
      medium: { thinking: { type: 'enabled' }, reasoning_effort: 'medium' },
      high: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
      max: { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
    },
    hint: '智谱部分新版模型强制开启思考（无法关闭），否则用 thinking 开关 + reasoning_effort 调强度。',
  },
  opencode: {
    label: 'OpenCode Go',
    // Go 网关是 OpenAI 兼容层：强度统一用 reasoning_effort；不提供「关闭」，off 落到 low
    map: {
      off: { reasoning_effort: 'low' },
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      max: { reasoning_effort: 'max' },
    },
    hint: 'OpenCode Go 走 OpenAI 兼容接口，思考强度用 reasoning_effort；不支持关闭，「关闭」按 low 发送。',
  },
  openai: {
    label: 'OpenAI',
    // 无真正「关闭」：off 落到最低档 low
    map: {
      off: { reasoning_effort: 'low' },
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      max: { reasoning_effort: 'max' },
    },
    hint: 'OpenAI 思考无「关闭」，最低档为「低」。',
  },
  generic: {
    label: 'OpenAI 兼容',
    map: {
      off: { enable_thinking: false },
      low: { reasoning_effort: 'low' },
      medium: { reasoning_effort: 'medium' },
      high: { reasoning_effort: 'high' },
      max: { reasoning_effort: 'max' },
    },
    hint: '通用 OpenAI 兼容接口：关闭用 enable_thinking，强度用 reasoning_effort；识别不到的服务按此处理。',
  },
}

// 依据档位生成要追加到请求体的思考参数；未知档位返回 null（不传，跟随模型默认）
// 兼容旧配置里已废弃的 'auto'：同样返回 null。
export function buildThinkingParams(baseURL, level) {
  if (!level || level === 'auto') return null
  const provider = detectProvider(baseURL)
  return PROVIDER_THINKING[provider].map[level] || null
}

// 设置页展示用：统一五档。若已存值不在列表里（如旧版本的 auto），追加进去保证下拉能显示当前值。
export function getThinkingOptions(current) {
  const options = THINKING_LEVELS.map((value) => ({ value, label: LEVEL_LABELS[value] }))
  if (current && !THINKING_LEVELS.includes(current)) {
    options.push({ value: current, label: current === 'auto' ? '跟随模型默认' : current })
  }
  return options
}

// 当前供应商的说明文案
export function getThinkingHint(baseURL) {
  return PROVIDER_THINKING[detectProvider(baseURL)].hint
}

// 当前供应商显示名（用于设置页小标题）
export function getProviderLabel(baseURL) {
  return PROVIDER_THINKING[detectProvider(baseURL)].label
}
