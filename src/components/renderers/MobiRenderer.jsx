// MOBI 渲染器：@lingo-reader/mobi-parser 解析 + iframe srcdoc 渲染
// 分页策略：把整本书（所有 spine 章节）拼进同一个文档，用 CSS columns 按视口宽度分页，
// 翻页 = iframe 内横向滚动。这样 KF8 书即使只有 3 个 spine 也能正常显示几十上百页。
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { initMobiFixed } from '../../lib/mobi'
import { tokenizeHtml } from '../../lib/tokenize'
import { paperColors, hexToRgba } from '../../lib/theme'
import { CTX_MAX, CTX_RADIUS } from '../../lib/constants'
import { getFlags } from '../../lib/uitest'
// 诊断策略③：瞬时跳页。平滑动画/滚动惯性在 iOS 上可能吞掉手势，用瞬时跳页验证（lib/uitest.js）
const scrollBehavior = () => (getFlags().instantScroll ? 'auto' : 'smooth')

// 正文字体：书籍内容用日文衬线，与 global.css 的 --book-font 保持一致。
// srcdoc 里的文档取不到父级 CSS 变量，只能写死字面量；末尾宋体兜底简体独有的字
const READING_FONT = "'Hiragino Mincho ProN', 'Yu Mincho', 'Noto Serif CJK JP', 'Songti SC', serif"
const GAP = 40 // column-gap 固定 40px，与 step 计算一致

const clamp = (v, min, max) => Math.min(max, Math.max(min, v))

// 分词结果按正文 HTML 缓存：同一个 combined.html 只分词一次（词典首载后 tokenize 很快）。
// 上限 2 本：整本书的分词 HTML 很大，iOS 上缓存多本会被系统回收内存
const TOK_CACHE_MAX = 2
const tokCache = new Map()
function tokCacheGet(key) {
  if (!tokCache.has(key)) return null
  const v = tokCache.get(key)
  tokCache.delete(key) // 读一次就挪到最新（LRU）
  tokCache.set(key, v)
  return v
}
function tokCacheSet(key, value) {
  tokCache.delete(key)
  tokCache.set(key, value)
  while (tokCache.size > TOK_CACHE_MAX) tokCache.delete(tokCache.keys().next().value)
}

/** 从章节 HTML 中提取 body 内部内容；无 body 的碎片（KF8 章节）则原样使用 */
function extractBody(html) {
  const m = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)
  return m ? m[1] : html
}

// 划词逻辑直接跑在 iframe 内部：iOS WebKit 对“父页面给 iframe 内容挂 touch 监听”支持很差，
// 只有 iframe 自己的脚本才可靠。iframe 内选中后通过 postMessage 把 {text,x,y} 交给父页面。
// 分词优先命中父页面预生成的 <span class="tok">（kuromoji 形态素）：单击选中单个词；
// 拖动时走逐字精确区间（caretRangeFromPoint），松手后两端才吸附到整词边界，
// 避免 iOS 上“一拖就是一长串 / 稍往下就跨行整段选中”。
// 未命中（纯英文/无分词）时回退到 Intl.Segmenter 词级选中。鼠标/触摸共用同一套逻辑。
const SELECT_SCRIPT = `
<script>
(function () {
  'use strict'
  var scroller = document.querySelector('.mobi-scroll')
  if (!scroller || !window.parent) return
  scroller.style.touchAction = 'none'
  document.documentElement.style.webkitUserSelect = 'none'
  document.documentElement.style.userSelect = 'none'
  document.documentElement.style.webkitTouchCallout = 'none'
  // iOS iframe 内 touch 监听需要 document 上先有监听才会稳定触发
  document.addEventListener('touchstart', function () {}, { passive: true })

  var layer = null
  function clearHighlight() {
    if (layer) { layer.remove(); layer = null }
  }
  // 清掉原生选区 + 自绘高亮（父页面关闭弹窗/操作条、翻页时通过 postMessage 调用）
  function clearSelection() {
    try {
      var sel = window.getSelection()
      if (sel) sel.removeAllRanges()
    } catch (err) {}
    clearHighlight()
  }
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return
    if (e.data && e.data.type === 'mobi-clear-selection') clearSelection()
  })
  // 拖动期间通知父页面不要吸附页码（否则会打断跨栏选择）
  function notifySelecting(active) {
    try { window.parent.postMessage({ type: 'mobi-selecting', active: !!active }, '*') } catch (err) {}
  }
  // 拖动中每帧增量更新高亮：复用已有 sel-box，只增删差额，避免整层重建的 GC/重排
  function updateHighlight(range) {
    if (!layer) {
      layer = document.createElement('div')
      layer.className = 'sel-layer'
      scroller.appendChild(layer)
    }
    var rects = range.getClientRects()
    var n = 0
    // 整屏跨多行的超长选区限制绘制行数，避免每帧重建几百个盒子卡住主线程
    var MAX_BOXES = 400
    for (var i = 0; i < rects.length && n < MAX_BOXES; i++) {
      var r = rects[i]
      if (!r.width || !r.height) continue
      var box = layer.children[n]
      if (!box) {
        box = document.createElement('div')
        box.className = 'sel-box'
        layer.appendChild(box)
      }
      box.style.left = (r.left + scroller.scrollLeft) + 'px'
      box.style.top = r.top + 'px'
      box.style.width = r.width + 'px'
      box.style.height = r.height + 'px'
      n++
    }
    while (layer.children.length > n) layer.lastChild.remove()
  }

  function caretFromPoint(x, y) {
    if (document.caretRangeFromPoint) {
      var r = document.caretRangeFromPoint(x, y)
      return r ? { node: r.startContainer, offset: r.startOffset } : null
    }
    if (document.caretPositionFromPoint) {
      var p = document.caretPositionFromPoint(x, y)
      return p ? { node: p.offsetNode, offset: p.offset } : null
    }
    return null
  }

  function cloneRange(range) {
    if (!range) return null
    try {
      return range.cloneRange()
    } catch (err) {
      return null
    }
  }

  function makeRange(a, b) {
    if (!a || !b || !a.node || !b.node) return null
    var first = a
    var second = b
    if (a.node !== b.node) {
      var pos = a.node.compareDocumentPosition(b.node)
      if (pos & Node.DOCUMENT_POSITION_PRECEDING || pos & Node.DOCUMENT_POSITION_CONTAINED_BY) {
        first = b
        second = a
      }
    } else if (a.offset > b.offset) {
      first = b
      second = a
    }
    var range = document.createRange()
    try {
      range.setStart(first.node, first.offset)
      range.setEnd(second.node, second.offset)
    } catch (err) {
      return null
    }
    return range
  }

  // —— kuromoji 分词 span 命中 ——
  // 点坐标 → 最近的 .tok 元素：优先 elementFromPoint（点落在 .tok 文本上），
  // 否则用 caretFromPoint 找所在文本节点再向上找 .tok（兼容落在词边界/留白处）
  function tokFromPoint(x, y) {
    var el = document.elementFromPoint(x, y)
    if (el && el.closest) {
      var tok = el.closest('.tok')
      if (tok) return tok
    }
    var caret = caretFromPoint(x, y)
    if (caret && caret.node) {
      var n = caret.node.nodeType === Node.TEXT_NODE ? caret.node.parentElement : caret.node
      if (n && n.closest) {
        var tok2 = n.closest('.tok')
        if (tok2) return tok2
      }
    }
    return null
  }

  function singleTokRange(tok) {
    var range = document.createRange()
    try {
      range.selectNodeContents(tok)
    } catch (err) {
      return null
    }
    return range
  }

  // 松手时把逐字区间的两端向外吸附到最近的整词边界：
  // 拖动中保持逐字精确（不跨行跳整段），最后只把首尾各自扩到一个词，避免“一拖一大片”。
  // 注意只在光标落在词中间时才扩：光标正好在词首/词尾时保持不动，
  // 否则端点落在词边界上会把相邻的整词也吃进来（多选一个词）
  function snapWordEnds(range) {
    if (!range || range.collapsed) return range
    var sn = range.startContainer
    if (sn && sn.nodeType === Node.TEXT_NODE) {
      var so = range.startOffset
      var sw = wordFromCaret({ node: sn, offset: so })
      if (sw && sw.startContainer === sn && so > sw.startOffset && so < sw.endOffset) {
        try { range.setStart(sn, sw.startOffset) } catch (err) {}
      }
    }
    var en = range.endContainer
    if (en && en.nodeType === Node.TEXT_NODE) {
      var eo = range.endOffset
      var ew = wordFromCaret({ node: en, offset: eo })
      if (ew && ew.endContainer === en && eo > ew.startOffset && eo < ew.endOffset) {
        try { range.setEnd(en, ew.endOffset) } catch (err) {}
      }
    }
    return range.collapsed ? null : range
  }

  var PHRASE_MAX = 12
  var STOP_RE = /[\\s、。，．,.;:!?！？…—―～「」『』（）()【】《》〈〉"'“”‘’\\n\\r]/
  // 回退选词（无 .tok 命中时）：Intl.Segmenter 按 Unicode 词边界分词（中英文均支持），
  // 光标落在标点/空白上时向两侧找最近的一个词；旧浏览器无 Segmenter 时回退为标点分隔的短语
  var SEGMENTER = null
  try { SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' }) } catch (err) {}
  function wordFromCaret(caret) {
    if (!caret || !caret.node) return null
    var node = caret.node
    var offset = caret.offset
    if (node.nodeType !== Node.TEXT_NODE) {
      node = node.firstChild
      while (node && node.nodeType !== Node.TEXT_NODE) node = node.firstChild
      offset = 0
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return null
    var data = node.data || ''
    if (!data.trim()) return null
    offset = Math.min(Math.max(0, offset), data.length)

    if (SEGMENTER) {
      var part = null
      var pick = function (i) {
        if (i < 0 || i >= data.length) return null
        var p = SEGMENTER.segment(data).containing(i)
        return p && p.isWordLike ? p : null
      }
      part = pick(offset) || pick(offset - 1) || pick(offset + 1)
      if (part) {
        var range = document.createRange()
        try {
          range.setStart(node, part.index)
          range.setEnd(node, part.index + part.segment.length)
        } catch (err) {
          return null
        }
        return range
      }
    }

    // 无分词器回退：标点/空白间的连续段（短语级）
    var left = offset
    var right = offset
    var n = 0
    while (left > 0 && n < PHRASE_MAX) {
      if (STOP_RE.test(data[left - 1])) break
      left--
      n++
    }
    n = 0
    while (right < data.length && n < PHRASE_MAX) {
      if (STOP_RE.test(data[right])) break
      right++
      n++
    }
    if (left === right) return null
    var range2 = document.createRange()
    try {
      range2.setStart(node, left)
      range2.setEnd(node, right)
    } catch (err) {
      return null
    }
    return range2
  }

  function applyRange(range) {
    if (!range || range.collapsed) return
    var sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    updateHighlight(range)
  }

  // 上下文长度：与主线程 constants.js 的 CTX_MAX/CTX_RADIUS 一致。
  // srcdoc 里没法 import，构建 srcDoc 时把数值替换进来（见 srcDoc 模板里的 __CTX_*__）
  var CTX_MAX = __CTX_MAX__
  var CTX_RADIUS = __CTX_RADIUS__
  // 一页的滚动步长（列宽 + 列间距），跨栏选择结束后用它对齐整页
  var COL_STEP = __COL_STEP__
  // 从选区向上找最近块级元素（段落），取整段文本作为翻译上下文
  function contextFromRange(range) {
    try {
      var node = range.startContainer
      if (node.nodeType === Node.TEXT_NODE) node = node.parentElement
      var blockRE = /^(P|DIV|LI|TD|BLOCKQUOTE|H[1-6]|SECTION|ARTICLE|DD|DT|TH|FIGCAPTION)$/
      var block = node
      while (block && block !== document.body) {
        if (blockRE.test(block.tagName)) break
        block = block.parentElement
      }
      var text = (block && block.textContent ? block.textContent : '').replace(/\\s+/g, ' ').trim()
      if (!text || text.length <= CTX_MAX) return text
      // 整段过长（如整本书一个 DIV）：以选区为中心截取左右各 CTX_RADIUS 字
      var selText = range.toString().replace(/\\s+/g, ' ').trim()
      var idx = text.indexOf(selText)
      var center = idx >= 0 ? idx : Math.floor(text.length / 2)
      return text.slice(Math.max(0, center - CTX_RADIUS), Math.min(text.length, center + CTX_RADIUS))
    } catch (err) {
      return ''
    }
  }

  function report(range) {
    if (!range || range.collapsed) return
    var text = range.toString().replace(/\\s+/g, ' ').trim()
    if (!text) return
    var rect = range.getBoundingClientRect()
    if (!rect || (!rect.width && !rect.height)) return
    window.parent.postMessage({ type: 'mobi-selection', text: text, context: contextFromRange(range), x: rect.left, y: rect.bottom }, '*')
  }

  var startTok = null
  var caretStart = null
  var lastRange = null
  var downPoint = null // 按下点：拖动判定用「与落点」的累计位移
  var lastPoint = null
  var moved = false
  // iOS 优化：touchmove 只记录坐标，统一在 rAF 里更新自绘高亮（轻量合帧）；
  // 拖动中不碰原生 selection（iOS 上高频操作开销大、会触发 selectionchange 风暴），
  // 松手时再一次性套用原生选区
  var pendingPoint = null
  var rafId = 0
  // 边缘自动滚列：手指停在左右边缘时持续横向滚，支持跨栏选择
  var autoScrollDir = 0
  var autoScrollRaf = 0
  var didAutoScroll = false
  var keepUntil = 0 // 手势结束后短暂保留高亮，别被随后的自动对齐滚动清掉
  var EDGE_ZONE = 24

  function begin(x, y) {
    // 新手势先清掉上一次的选区/高亮，避免旧高亮残留
    clearSelection()
    startTok = tokFromPoint(x, y)
    caretStart = caretFromPoint(x, y)
    downPoint = { x: x, y: y }
    lastPoint = { x: x, y: y }
    moved = false
    lastRange = null
    pendingPoint = null
    didAutoScroll = false
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    stopAutoScroll()
    notifySelecting(true)
    if (startTok) {
      // 按下即预高亮这一个词。不要写进 lastRange：快甩时 rAF 可能一帧都没跑，
      // end() 会用 lastRange 兜底，写进去就只剩起始词
      var pre = singleTokRange(startTok)
      if (pre && !pre.collapsed) updateHighlight(pre)
    }
  }

  // 起点 → 当前点的逐字区间。起点为空（起手落在留白）时以第一个有效光标为起点
  function rangeTo(x, y) {
    var cur = caretFromPoint(x, y)
    if (!cur) return null
    if (!caretStart) caretStart = cur
    // 始终用逐字精确区间（不用 token 整段），手指到哪选到哪，跨行也只选中经过的字符
    var range = makeRange(caretStart, cur)
    return range && !range.collapsed ? range : null
  }

  // rAF 合帧：一帧最多更新一次高亮，重活不塞进高频 move 事件
  function step() {
    rafId = 0
    if (!pendingPoint) return
    var p = pendingPoint
    pendingPoint = null
    var range = rangeTo(p.x, p.y)
    if (!range) return
    lastRange = range
    updateHighlight(range)
  }

  function stopAutoScroll() {
    autoScrollDir = 0
    if (autoScrollRaf) {
      cancelAnimationFrame(autoScrollRaf)
      autoScrollRaf = 0
    }
  }

  // 边缘自动滚列：停在左右边缘时一帧滚一点，再按同一坐标重新取光标延长选区
  function autoScrollStep() {
    autoScrollRaf = 0
    if (!autoScrollDir) return
    var before = scroller.scrollLeft
    scroller.scrollLeft = before + autoScrollDir * 24
    if (scroller.scrollLeft === before) {
      autoScrollDir = 0 // 滚到头
      return
    }
    didAutoScroll = true
    var p = pendingPoint || lastPoint
    if (p) {
      var range = rangeTo(p.x, p.y)
      if (range) {
        lastRange = range
        updateHighlight(range)
      }
    }
    autoScrollRaf = requestAnimationFrame(autoScrollStep)
  }

  function edgeDir(x) {
    if (x < EDGE_ZONE) return -1
    if (x > window.innerWidth - EDGE_ZONE) return 1
    return 0
  }

  function move(x, y) {
    if (!downPoint) return
    // 用「与落点」的累计位移判定拖动。慢速拖动每次只挪 1-2px，
    // 按单次事件位移判定会永远当成单击（iPhone 上很常见）
    if (!moved && Math.abs(x - downPoint.x) + Math.abs(y - downPoint.y) > 6) moved = true
    lastPoint = { x: x, y: y }
    if (!moved) return
    pendingPoint = { x: x, y: y }
    if (!rafId) rafId = requestAnimationFrame(step)
    // 手指进入左右边缘：启动自动滚列，支持选到本栏之外的文字
    var d = edgeDir(x)
    if (d) {
      if (autoScrollDir !== d) {
        autoScrollDir = d
        if (!autoScrollRaf) autoScrollRaf = requestAnimationFrame(autoScrollStep)
      }
    } else {
      stopAutoScroll()
    }
  }

  function resetGesture() {
    startTok = null
    caretStart = null
    lastRange = null
    downPoint = null
    lastPoint = null
    moved = false
    pendingPoint = null
    didAutoScroll = false
  }

  function end(x, y, cancelled) {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    stopAutoScroll()
    pendingPoint = null
    if (cancelled) {
      // touchcancel（系统接管手势/来电等）只清理，不上报，否则会误弹操作条
      clearSelection()
      resetGesture()
      notifySelecting(false)
      return
    }
    // 跨栏选择结束后把列对齐到整页（自动滚列只差 0-24px），避免停在半列
    if (didAutoScroll && COL_STEP > 0) {
      scroller.scrollLeft = Math.round(scroller.scrollLeft / COL_STEP) * COL_STEP
      keepUntil = Date.now() + 800 // 对齐产生的 scroll 事件别把刚选的高亮清掉
    }
    // 用松手坐标同步算一次区间：快甩时 rAF 可能一帧都没跑，
    // 只用拖动过程中的 lastRange 会漏掉最后一截，甚至只剩起始词
    var range = null
    if (moved) {
      if (x != null && y != null) range = rangeTo(x, y)
      if (!range) range = lastRange
      if (range) range = snapWordEnds(cloneRange(range))
    }
    if (!range && startTok) {
      // 有 kuromoji 词：单击 = 整词
      range = singleTokRange(startTok)
    }
    if (!range && caretStart) {
      // 未命中 .tok（纯英文/数字等）：单击也按 Intl.Segmenter 选一个词
      range = wordFromCaret(caretStart)
    }
    if (range && !range.collapsed) {
      applyRange(range)
      report(range)
    } else {
      clearSelection()
    }
    resetGesture()
    notifySelecting(false)
  }

  function onDown(e) {
    e.preventDefault()
    var t = e.touches && e.touches[0]
    begin(t ? t.clientX : e.clientX, t ? t.clientY : e.clientY)
  }
  function onMove(e) {
    // touch-action:none 之外再兜一层，防止 iOS 把拖动判成滚动/回弹
    if (e.cancelable) e.preventDefault()
    var t = e.touches && e.touches[0]
    move(t ? t.clientX : e.clientX, t ? t.clientY : e.clientY)
  }
  function onUp(e) {
    e.preventDefault()
    var t = e.changedTouches && e.changedTouches[0]
    // touchend 的最终坐标必须用上：拖动过程中最后一帧可能还没跑
    end(t ? t.clientX : e.clientX, t ? t.clientY : e.clientY, false)
  }
  function onCancel() {
    end(0, 0, true)
  }

  document.addEventListener('touchstart', onDown, { passive: false })
  document.addEventListener('touchmove', onMove, { passive: false })
  document.addEventListener('touchend', onUp, { passive: false })
  document.addEventListener('touchcancel', onCancel, { passive: false })
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0) return
    onDown(e)
  })
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', function (e) {
    if (e.button !== 0) return
    onUp(e)
  })
  scroller.addEventListener('scroll', function () {
    // 自动滚列时高亮由 autoScrollStep 维护；手势刚结束的对齐滚动也要保留选区
    if (autoScrollDir || Date.now() < keepUntil) return
    clearSelection()
  }, { passive: true })
})()
</script>`

export default function MobiRenderer({ ref, book, progress, fontSize, selectMode, theme, onProgress, onSelection, onNavZone }) {
  const [mobi, setMobi] = useState(null)
  const [spine, setSpine] = useState([])
  const [error, setError] = useState(null)
  const containerRef = useRef(null)
  const frameRef = useRef(null)
  const observerRef = useRef(null)

  const [colWidth, setColWidth] = useState(0)
  const [padX, setPadX] = useState(28) // 左右留白（跟随 CSS --page-zone），用于 iframe 内列 padding
  const [pageInfo, setPageInfo] = useState({ pageIndex: 0, totalPages: 0 })

  const [tokHtml, setTokHtml] = useState(null)
  const [tokPending, setTokPending] = useState(false)
  // iframe 内容就绪并完成页码恢复前先隐藏：否则 iframe 首帧会画在第一页，再跳到保存位置（闪页）
  const [ready, setReady] = useState(false)

  const pageIndexRef = useRef(progress?.pageIndex ?? 0)
  // 程序化翻页的目标页。理由同 TxtRenderer：平滑滚动途中反推的页码滞后，
  // 连点会“白点”，而按中间值取整的吸附会把页面拉回出发页。
  const navTargetRef = useRef(null)
  const didRestoreRef = useRef(false)
  const needsRestoreRef = useRef(true)
  const initialPageRef = useRef(progress?.pageIndex ?? null)
  const initialRatioRef = useRef(progress?.pageIndex == null ? (progress?.percentage ?? 0) : null)
  // iframe 正在拖动选词：暂停整页吸附，避免滚动位置被拉走打断跨栏选择
  const selectingRef = useRef(false)

  // 1. 初始化解析器
  useEffect(() => {
    let alive = true
    let m = null
    ;(async () => {
      try {
        m = await initMobiFixed(new File([book.blob], book.title))
        if (!alive) {
          m.destroy()
          return
        }
        setMobi(m)
        setSpine(m.getSpine())
      } catch (e) {
        if (alive) setError(e.message)
      }
    })()
    return () => {
      alive = false
      observerRef.current?.disconnect()
      m?.destroy() // 释放 blob URL
    }
  }, [book.id, book.blob, book.title])

  // 2. 合并所有 spine 章节为一份连续文档
  const combined = useMemo(() => {
    if (!mobi || !spine.length) return null
    const cssHrefs = []
    const parts = []
    for (const ch of spine) {
      let c
      try {
        c = mobi.loadChapter(ch.id)
      } catch {
        continue
      }
      if (!c) continue
      for (const css of c.css || []) {
        if (css?.href && !cssHrefs.includes(css.href)) cssHrefs.push(css.href)
      }
      parts.push(extractBody(c.html))
    }
    if (!parts.length) return null
    return { html: parts.join('\n'), css: cssHrefs }
  }, [mobi, spine])

  // 解析完成但没有可用内容时直接报错
  useEffect(() => {
    if (mobi && spine.length && !combined) setError('未解析到可显示的章节内容')
  }, [mobi, spine, combined])

  // 4. 划词模式下把合并正文送 Worker 做 kuromoji 分词，包成 <span class="tok">
  //    分词是异步的：先渲染原文，分词完成后热替换（不阻塞阅读，字典首载约 17MB）。
  //    缓存按 HTML 字符串复用，避免开关划词模式时重复分词。
  useEffect(() => {
    if (!selectMode || !combined) {
      setTokHtml(null)
      setTokPending(false)
      return
    }
    const cached = tokCacheGet(combined.html)
    if (cached) {
      setTokHtml(cached)
      setTokPending(false)
      return
    }
    let alive = true
    setTokPending(true)
    ;(async () => {
      try {
        const html = await tokenizeHtml(combined.html)
        if (!alive) return
        tokCacheSet(combined.html, html)
        setTokHtml(html)
      } catch {
        // 分词失败（词典下载失败等）则维持原文，SELECT_SCRIPT 会走 Intl.Segmenter 回退
        if (alive) setTokHtml(null)
      } finally {
        if (alive) setTokPending(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [selectMode, combined])

  // 3. 容器宽度 -> 列宽（一屏一列）
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      // 左右留白：容器的 padding（--page-zone）读不到时用 28px 兑底（当前 .renderer-container
      // 没有 padding，所以实际就是 28px）。这个值既是 iframe 内列 padding，也是正文文字
      // 距屏边的内缩，因此报给 Reader 当翻页热区宽度——热区刚好停在文字边缘。
      const pad = parseFloat(getComputedStyle(el).paddingLeft) || 28
      setPadX(pad)
      onNavZone?.(pad)
      setColWidth(Math.max(100, Math.floor(el.clientWidth - pad * 2)))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      ro.disconnect()
      onNavZone?.(null) // 卸载后热区回到默认 --page-zone
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- onNavZone 是稳定的 setState 引用

  // 4. 组装 srcdoc
  const srcDoc = useMemo(() => {
    if (!combined || !colWidth) return null
    // 纸面色从 CSS 变量取（iframe 里看不到父页变量），别在这里写死颜色
    const paper = paperColors()
    const tokHover = hexToRgba(paper.accent, 0.14)
    const selBox = hexToRgba(paper.accent, 0.28)
    const cssLinks = combined.css.map((href) => `<link rel="stylesheet" href="${href}">`).join('\n')
    const bodyHtml = selectMode && tokHtml ? tokHtml : combined.html
    // srcdoc 里的脚本拿不到主线程常量，构建时把当前值注入
    const selectScript = selectMode
      ? SELECT_SCRIPT.replace('__CTX_MAX__', String(CTX_MAX))
          .replace('__CTX_RADIUS__', String(CTX_RADIUS))
          .replace('__COL_STEP__', String(colWidth + GAP))
      : ''
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${cssLinks}
<style>
  html,body{width:100%;height:100%;margin:0;padding:0;overflow:hidden;overscroll-behavior:none}
  body{background:${paper.bg}}
  .mobi-scroll{position:absolute;inset:0;overflow-x:auto;overflow-y:hidden;overscroll-behavior:contain;
    direction:ltr;writing-mode:horizontal-tb;scrollbar-width:none}
  .mobi-scroll::-webkit-scrollbar{display:none}
  .mobi-cols{height:100%;box-sizing:border-box;padding:36px ${padX}px;
    column-width:${colWidth}px;column-gap:${GAP}px;column-fill:auto;
    direction:ltr;writing-mode:horizontal-tb;
    font-family:${READING_FONT};font-size:${fontSize}px;line-height:1.9;
    color:${paper.fg};word-break:break-word}
  .mobi-cols img{max-width:100%;height:auto}
  .tok{white-space:pre-wrap}
  .tok:hover{background:${tokHover};border-radius:3px}
  .sel-layer{position:absolute;inset:0;pointer-events:none;z-index:3}
  .sel-box{position:absolute;background:${selBox};border-radius:2px}
</style></head><body><div class="mobi-scroll"><div class="mobi-cols">${bodyHtml}</div></div>${selectScript}</body></html>`
    // theme 不在回调里出现，但必须留着：纸面色是从 CSS 变量读的，
    // 主题一变变量就变，theme 是通知「该重算颜色」的唯一信号
  }, [combined, colWidth, padX, fontSize, theme, selectMode, tokHtml]) // eslint-disable-line react-hooks/exhaustive-deps

  // srcDoc 重建（改字号/窗口大小）后，iframe 重新加载时要回到当前页
  useLayoutEffect(() => {
    if (srcDoc) {
      needsRestoreRef.current = true
      setReady(false) // 重载期间先隐藏，避免闪到第一页再跳回来
    }
  }, [srcDoc])

  const report = (pageIndex, totalPages) => {
    const page = clamp(pageIndex, 0, totalPages - 1)
    pageIndexRef.current = page
    setPageInfo({ pageIndex: page, totalPages })
    onProgress({
      pageIndex: page,
      totalPages,
      chapterIndex: 0,
      chapterScrollRatio: totalPages > 1 ? page / (totalPages - 1) : 0,
      percentage: totalPages > 0 ? (page + 1) / totalPages : 0,
    })
  }

  // iframe 内的划词脚本通过 postMessage 上报选区（坐标为 iframe 视口坐标，需加 iframe 偏移）
  useEffect(() => {
    const onMessage = (e) => {
      if (e.source !== frameRef.current?.contentWindow) return
      const data = e.data
      if (!data) return
      if (data.type === 'mobi-selecting') {
        selectingRef.current = !!data.active
        return
      }
      if (data.type !== 'mobi-selection') return
      const frameRect = frameRef.current?.getBoundingClientRect()
      if (!frameRect) return
      onSelection?.({
        text: data.text,
        context: data.context || '',
        x: data.x + frameRect.left,
        y: data.y + frameRect.top,
        fromTouch: true,
      })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onSelection])

  // 5. iframe 加载完成：测量页数、恢复页码、绑定滚动
  const handleFrameLoad = () => {
    const win = frameRef.current?.contentWindow
    const doc = win?.document
    if (!doc || !colWidth) return
    const scroller = doc.querySelector('.mobi-scroll')
    if (!scroller) return
    selectingRef.current = false // 新文档：上一次（可能被中断的）拖动状态作废
    const step = colWidth + GAP
    let raf = 0
    let snapTimer = 0

    const measure = () => {
      if (frameRef.current?.contentDocument !== doc) return // iframe 已被替换
      const totalPages = Math.max(1, Math.round(scroller.scrollWidth / step))
      let page
      if (needsRestoreRef.current) {
        needsRestoreRef.current = false
        if (!didRestoreRef.current) {
          didRestoreRef.current = true
          page =
            initialPageRef.current != null
              ? initialPageRef.current
              : Math.round((initialRatioRef.current ?? 0) * (totalPages - 1))
        } else {
          page = pageIndexRef.current
        }
      } else {
        page = Math.round(scroller.scrollLeft / step)
      }
      page = clamp(page, 0, totalPages - 1)
      scroller.scrollLeft = page * step
      navTargetRef.current = null // 重算后旧的翻页目标作废
      report(page, totalPages)
      // 页码恢复完成后再显示，用户首帧看到的就是保存的位置
      setReady(true)
    }

    const onScroll = () => {
      // 自绘高亮由 iframe 内的 scroll 监听清理（自动滚列时要保留），这里不要抢着删
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        if (frameRef.current?.contentDocument !== doc) return
        const totalPages = Math.max(1, Math.round(scroller.scrollWidth / step))
        const page = clamp(Math.round(scroller.scrollLeft / step), 0, totalPages - 1)
        report(page, totalPages)
      })
      // 滚动停止后吸附到最近的完整页（手指滑动翻页后不能停在半页）
      clearTimeout(snapTimer)
      snapTimer = setTimeout(snapToPage, 200)
    }
    const snapToPage = () => {
      if (frameRef.current?.contentDocument !== doc) return
      if (selectingRef.current) return // 正在拖动选词，别把滚动位置吸走
      const totalPages = Math.max(1, Math.round(scroller.scrollWidth / step))
      const intended = navTargetRef.current
      const page =
        intended != null
          ? clamp(intended, 0, totalPages - 1)
          : clamp(Math.round(scroller.scrollLeft / step), 0, totalPages - 1)
      const target = page * step
      if (Math.abs(target - scroller.scrollLeft) > 1) scroller.scrollTo({ left: target, behavior: scrollBehavior() })
      else if (intended != null) navTargetRef.current = null
    }

    requestAnimationFrame(measure)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('scrollend', snapToPage)
    doc.fonts?.ready?.then(measure).catch(() => {})
    observerRef.current?.disconnect()
    observerRef.current = new ResizeObserver(measure)
    observerRef.current.observe(scroller)
  }

  // 6. 对外翻页 API：横向滚动一列
  useImperativeHandle(
    ref,
    () => {
      const move = (delta) => {
        const doc = frameRef.current?.contentDocument
        if (!doc || !colWidth) return
        const scroller = doc.querySelector('.mobi-scroll')
        if (!scroller) return
        const step = colWidth + GAP
        const totalPages = pageInfo.totalPages || 1
        // 以「上一个目标页」为基准：连点时不会因为动画未完成而原地踏步
        const base = navTargetRef.current ?? pageIndexRef.current
        const target = clamp(base + delta, 0, totalPages - 1)
        navTargetRef.current = target
        scroller.scrollTo({ left: target * step, behavior: scrollBehavior() })
      }
      return {
        next: () => move(1),
        prev: () => move(-1),
        goToPercent: (p) => {
          const doc = frameRef.current?.contentDocument
          const scroller = doc?.querySelector('.mobi-scroll')
          if (!scroller) return
          const step = colWidth + GAP
          const totalPages = Math.max(1, Math.round(scroller.scrollWidth / step))
          navTargetRef.current = null // 瞬时跳转，不走平滑动画
          // 先算目标页再对齐到列宽步长，保证落在完整页
          const target = clamp(Math.round(p * (totalPages - 1)), 0, totalPages - 1)
          scroller.scrollTo({ left: target * step, behavior: 'auto' })
        },
      }
    },
    [colWidth, pageInfo.totalPages],
  )

  return (
    <div className="renderer-container" ref={containerRef}>
      {error ? (
        <div className="placeholder">
          <span>打开失败：{error}</span>
        </div>
      ) : !srcDoc ? (
        <div className="placeholder">
          <span>{combined ? '加载中…' : '解析中…'}</span>
        </div>
      ) : (
        <>
          {!ready && (
            <div className="placeholder mobi-loading">
              <span>加载中…</span>
            </div>
          )}
          {/* 未完成页码恢复前隐藏，避免闪到第一页；恢复后由 measure() 置 ready 再显示 */}
          {/* 划词模式下 iframe 内 SELECT_SCRIPT 独占上报，通用 useSelection 会跳过它 */}
          <iframe
            ref={frameRef}
            className="trans-iframe mobi-frame"
            data-selection-owner={selectMode ? 'mobi' : undefined}
            srcDoc={srcDoc}
            sandbox="allow-same-origin allow-scripts"
            onLoad={handleFrameLoad}
            title={book.title}
            style={{ visibility: ready ? 'visible' : 'hidden' }}
          />
        </>
      )}
      {pageInfo.totalPages > 0 && (
        <div className="txt-page-hint">
          {pageInfo.pageIndex + 1} / {pageInfo.totalPages}
        </div>
      )}
      {selectMode && tokPending && !tokHtml && <div className="txt-page-hint tok-pending">划词词典加载中…</div>}
    </div>
  )
}
