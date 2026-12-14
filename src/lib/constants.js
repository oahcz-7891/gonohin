// 全局常量：存储 key、默认设置、API 预设、格式定义

export const STORE_KEYS = {
  settings: 'gonohin:settings',
  progressPrefix: 'gonohin:progress:',
}

export const DEFAULT_SETTINGS = {
  apiKey: '',
  baseURL: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  theme: 'dark', // dark | light | system（深色是主调色板，见 styles/global.css）
  // 思考强度档位（off=关 | low | medium | high | max），统一五档、原样透传，按 baseURL 识别供应商映射
  thinkingNormal: 'off', // 普通翻译
  thinkingDeep: 'off', // 深度翻译
}

// OpenAI 兼容 API 预设（均为国内可直接访问的服务）
export const API_PRESETS = [
  { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' },
  // OpenCode Go：OpenAI 兼容网关，路径为 /zen/go/v1 + /chat/completions
  { name: 'OpenCode Go', baseURL: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash-1017' },
  { name: '通义千问', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { name: '智谱', baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
]

// 翻译上下文长度控制：划词只发给模型的上文，仅用于理解语境/专有名词，不参与翻译。
// 整段 ≤ CTX_MAX 时整段发送；超长则以选区为中心截取左右各 CTX_RADIUS 字。
// 数值越小输入 token 越少、生成/排队越快，但上下文信息也越少。改这里即可全局调整。
export const CTX_MAX = 30
export const CTX_RADIUS = 15

export const FORMATS = { EPUB: 'EPUB', PDF: 'PDF', MOBI: 'MOBI', TXT: 'TXT' }

// 扩展名 → 格式
export const FORMAT_BY_EXT = {
  epub: FORMATS.EPUB,
  pdf: FORMATS.PDF,
  mobi: FORMATS.MOBI,
  azw3: FORMATS.MOBI, // KF8 与 MOBI 同为 PalmDB 容器
  txt: FORMATS.TXT,
}

// 魔数检测（双保险）：PDF 头、ZIP(PK\x03\x04)、MOBI（BOOKMOBI 位置随记录数变化，用子串搜索）
export const MAGIC = {
  PDF: '%PDF-',
  ZIP: [0x50, 0x4b, 0x03, 0x04],
  MOBI: 'BOOKMOBI',
}

// 书架卡片支持的导入文件扩展名
export const ACCEPT_EXTS = '.epub,.pdf,.mobi,.azw3,.txt'

// <input type="file" accept>：扩展名 + 对应 MIME 双保险（桌面 / 安卓）。
// 注意 iOS：Safari 的文件选择器会把 accept 里的条目解析成系统 UTI（没有扩展名兜底），
// .mobi / .azw3 在 iOS 上没有对应 UTI —— 整条会置灰、根本点不中。
export const ACCEPT_TYPES = [
  ACCEPT_EXTS,
  'application/epub+zip',
  'application/pdf',
  'application/x-mobipocket-ebook',
  'application/vnd.amazon.ebook',
  'text/plain',
].join(',')

// iOS 专用：application/octet-stream 在 iOS 上映射到 public.data（几乎所有文件都算），
// 所以 .mobi/.azw3 不再置灰。同时它不是图片类型 —— 系统直接进「文件」App，
// 不会弹「照片图库 / 拍照或录像 / 选取文件」的来源选择菜单。
// 代价是选择器不再过滤类型，真正的过滤放在 importBook 的 magic + 扩展名校验里。
export const ACCEPT_TYPES_IOS = 'application/octet-stream'
