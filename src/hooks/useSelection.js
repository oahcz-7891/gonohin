// 划词统一上报：监听 document（PDF/TXT）与 iframe（MOBI）的 mouseup / touchend / selectionchange，
// 产出 { text, x, y, fromTouch }（主视图 viewport 坐标）交给翻译弹窗。
// iOS 长按后选区可能到 touchend 之后才真正提交，且 selectionchange 并不可靠，
// 所以在 touch 期间额外轮询一小段窗口，读到选区即上报（保留系统菜单，只补 AI 翻译入口）。
// EPUB 不用本 hook——epubjs 提供内置 selected 事件（坐标换算在渲染器内做）。

import { useCallback, useEffect, useRef } from 'react'
import { CTX_MAX, CTX_RADIUS } from '../lib/constants'
import { getFlags } from '../lib/uitest'

// 从选区向上找最近的块级元素（段落），取整段文本作为翻译上下文
function extractContext(range) {
  try {
    let node = range.startContainer
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement
    const blockRE = /^(P|DIV|LI|TD|BLOCKQUOTE|H[1-6]|SECTION|ARTICLE|DD|DT|TH|FIGCAPTION)$/
    let block = node
    while (block && block !== document.body) {
      if (blockRE.test(block.tagName)) break
      block = block.parentElement
    }
    const text = (block?.textContent || '').replace(/\s+/g, ' ').trim()
    if (!text || text.length <= CTX_MAX) return text
    // 整段过长（如整本书一个 DIV）：以选区为中心截取左右各 CTX_RADIUS 字
    const selText = range.toString().trim()
    const idx = text.indexOf(selText)
    const center = idx >= 0 ? idx : Math.floor(text.length / 2)
    return text.slice(Math.max(0, center - CTX_RADIUS), Math.min(text.length, center + CTX_RADIUS))
  } catch {
    return ''
  }
}

export function useSelection(onSelect) {
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  // 已绑定的所有文档（主文档 + MOBI 的 iframe 文档），清选区时要逐个清
  const docsRef = useRef([])

  useEffect(() => {
    // 在某 document 上监听划词；offsetX/Y 是该文档相对主视图的偏移
    const attach = (doc, offsetX, offsetY) => {
      let timer = 0
      let pollTimer = 0

      const stopPoll = () => {
        clearInterval(pollTimer)
        pollTimer = 0
      }

      const read = (fromTouch = false) => {
        const sel = doc.getSelection()
        const text = sel?.toString().trim()
        if (!text || sel.rangeCount === 0) return false
        const rect = sel.getRangeAt(0).getBoundingClientRect()
        if (!rect || (rect.width === 0 && rect.height === 0)) return false
        const context = extractContext(sel.getRangeAt(0))
        onSelectRef.current({ text, context, x: rect.left + offsetX, y: rect.bottom + offsetY, fromTouch })
        return true
      }

      // iOS 长按：选区可能在 touchend 之后才提交，轮询一小段窗口兜底
      const startPoll = (duration) => {
        stopPoll()
        const startAt = Date.now()
        pollTimer = setInterval(() => {
          if (read(true) || Date.now() - startAt > duration) stopPoll()
        }, 150)
      }

      const handler = (e) => {
        if (e.type === 'touchend') {
          requestAnimationFrame(() => read(true))
          startPoll(2000)
        } else {
          read(false)
        }
      }
      const onSelectionChange = () => {
        // 触屏的原生选择手柄、双击选词等只触发 selectionchange，
        // 用防抖等选区稳定后再上报
        clearTimeout(timer)
        timer = setTimeout(() => read(false), 250)
      }
      // 策略：热区上的触摸不启动轮询。诊断开关打开时生效。
      // 理由：翻页这一触也会启动 2.5s 轮询，只要文档里残着一个旧选区，
      // 它就会被重新上报 → 重弹操作条 + 全屏遮罩 → 下一次点击就被遮罩吃了。
      const onTouchStart = (e) => {
        if (getFlags().skipPollOnNav && e.target?.closest?.('.page-nav')) return
        startPoll(2500)
      }

      doc.addEventListener('mouseup', handler)
      doc.addEventListener('touchend', handler, { passive: true })
      doc.addEventListener('touchstart', onTouchStart, { passive: true })
      doc.addEventListener('selectionchange', onSelectionChange)
      return () => {
        clearTimeout(timer)
        stopPoll()
        doc.removeEventListener('mouseup', handler)
        doc.removeEventListener('touchend', handler)
        doc.removeEventListener('touchstart', onTouchStart)
        doc.removeEventListener('selectionchange', onSelectionChange)
      }
    }

    const detachMain = attach(document, 0, 0)
    const detachFrames = []
    const boundDocs = new WeakSet()

    const track = (doc) => {
      if (!docsRef.current.includes(doc)) docsRef.current.push(doc)
    }
    track(document)

    // 轮询已挂载的 .trans-iframe（MOBI 渲染器标记的），自动绑定其内容文档。
    // 注意：iframe 翻章后内容重新加载，contentDocument 是新对象——按文档标记而非元素标记，
    // 否则新文档不会补绑（划词失效）。
    const pollFrames = setInterval(() => {
      document.querySelectorAll('iframe.trans-iframe').forEach((iframe) => {
        // MOBI 划词模式下由 iframe 内的 SELECT_SCRIPT 独占上报：
        // 通用监听读到的是同一份原生选区，会重复上报并把已打开的翻译弹窗打回操作条
        if (iframe.dataset.selectionOwner === 'mobi') return
        const doc = iframe.contentDocument
        if (!doc || boundDocs.has(doc)) return
        boundDocs.add(doc)
        track(doc)
        const rect = iframe.getBoundingClientRect()
        detachFrames.push(attach(doc, rect.left, rect.top))
      })
    }, 800)

    return () => {
      detachMain()
      detachFrames.forEach((d) => d())
      clearInterval(pollFrames)
      docsRef.current = []
    }
  }, [])

  // 把所有已绑定文档里的选区清掉。只清状态没用：DOM 里的选区还在，
  // 轮询一读就又上报一次，操作条/遮罩会重新弹出来（见 lib/uitest.js 策略⑤）
  // 清掉所有已绑定文档的选区（稳定引用，供 Reader 的 effect 依赖）
  const clearSelections = useCallback(() => {
    for (const doc of docsRef.current) {
      try {
        doc.getSelection()?.removeAllRanges()
      } catch {
        /* 跨域 iframe 会抛，忽略 */
      }
    }
    // MOBI 自绘高亮不在原生选区里，发消息让 iframe 内脚本一起清
    document.querySelectorAll('iframe[data-selection-owner="mobi"]').forEach((iframe) => {
      try {
        iframe.contentWindow?.postMessage({ type: 'mobi-clear-selection' }, '*')
      } catch {
        /* iframe 已卸载，忽略 */
      }
    })
  }, [])

  return { clearSelections }
}
