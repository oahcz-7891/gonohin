// 书籍导入管线：格式识别（扩展名+魔数双保险）→ 元数据提取 → 入库

import ePub from 'epubjs'
import { initMobiFixed } from './mobi'
import './pdf.js' // 副作用：确保 pdfjs worker 已配置
import { extractPdfMeta, renderPdfCover } from './pdf'
import { FORMATS, FORMAT_BY_EXT, MAGIC, ACCEPT_EXTS, ACCEPT_TYPES, ACCEPT_TYPES_IOS } from './constants'
import { putBook, putCover, getAllBooks } from './db'

/**
 * 读文件头部字节，按偏移识别格式。
 * 返回 FORMATS.* 或 null（既无已知魔数、扩展名也不在白名单 → 不支持）。
 * 注意：iOS 上不设 accept（见 constants.js 的 ACCEPT_TYPES），选择器不会再帮我们过滤，
 * 所以这里的校验是唯一的守门人 —— 不能像以前那样把未知文件一律当 TXT 收下。
 */
export async function detectFormat(file) {
  // 前 4KB 覆盖 PalmDB 头 + 偏移表的可变长度（BOOKMOBI 在 record0 的偏移 16 处，不固定）
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer())
  const ascii = (start, len) => String.fromCharCode(...head.slice(start, start + len))
  const hasSubstr = (s) => String.fromCharCode(...head).includes(s)

  if (ascii(0, 5) === MAGIC.PDF) return FORMATS.PDF
  if (head[0] === MAGIC.ZIP[0] && head[1] === MAGIC.ZIP[1] && head[2] === MAGIC.ZIP[2] && head[3] === MAGIC.ZIP[3]) {
    return FORMATS.EPUB
  }
  if (hasSubstr(MAGIC.MOBI)) return FORMATS.MOBI

  // 无魔数则按扩展名兜底；纯文本没有文件头特征
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (FORMAT_BY_EXT[ext]) return FORMAT_BY_EXT[ext]
  return null
}

/** 按格式提取元数据 + 封面 Blob */
async function extractMeta(format, file, blob) {
  const fallbackName = file.name.replace(/\.(epub|pdf|mobi|azw3|txt)$/i, '')

  switch (format) {
    case FORMATS.EPUB: {
      const book = ePub(await blob.arrayBuffer())
      // metadata / cover 都是异步解析的：ePub() 只是构造，ready 之前 packaging 还没建好。
      // 直接用 book.metadata 拿到的是 undefined（Book 上根本没有这个属性）。
      await book.ready
      const m = book.packaging?.metadata || {}
      let coverBlob = null
      try {
        const coverUrl = await book.cover
        if (coverUrl) coverBlob = await (await fetch(coverUrl)).blob()
      } catch { /* 无封面忽略 */ }
      // opened 比 ready 更晚 resolve：epubjs 在 store() 里挂了 opened.then(() => this.resources...)
      // 的回调，destroy() 会把 resources 置空；不等 opened 就销毁，那个回调会抛未捕获的 rejection。
      await book.opened
      book.destroy()
      return { title: m.title || fallbackName, author: (m.creator || '').trim(), coverBlob }
    }
    case FORMATS.PDF: {
      const data = await blob.arrayBuffer()
      const [meta, coverBlob] = await Promise.all([
        extractPdfMeta(data, fallbackName),
        renderPdfCover(data),
      ])
      return { title: meta.title || fallbackName, author: meta.author, coverBlob }
    }
    case FORMATS.MOBI: {
      const mobi = await initMobiFixed(new File([blob], file.name))
      const m = await mobi.getMetadata()
      let coverBlob = null
      try {
        const coverUrl = await mobi.getCoverImage()
        if (coverUrl) coverBlob = await (await fetch(coverUrl)).blob()
      } catch { /* 无封面忽略 */ }
      mobi.destroy()
      return { title: m.title || fallbackName, author: (m.author || []).join(', '), coverBlob }
    }
    case FORMATS.TXT:
    default:
      return { title: fallbackName, author: '', coverBlob: null }
  }
}

/**
 * 导入一本书到 IndexedDB。
 * 返回 { ok: true, reason: null } 或 { ok: false, reason: '错误信息' }
 */
export async function importBook(file) {
  const format = await detectFormat(file)
  if (!format) return { ok: false, reason: `不支持的格式：${file.name}` }
  if (!file.size) return { ok: false, reason: `「${file.name}」是空文件` }
  const blob = file

  try {
    const { title, author, coverBlob } = await extractMeta(format, file, blob)

    // 去重：同书名+格式+大小视为同一本书
    const existing = await getAllBooks()
    if (existing.some((b) => b.title === title && b.format === format && b.size === blob.size)) {
      return { ok: false, reason: `「${title}」已在书架上` }
    }

    const id = `${format}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await putBook({ id, title, author, format, size: blob.size, addedAt: Date.now(), blob })
    if (coverBlob) await putCover(id, coverBlob)

    return { ok: true, reason: null }
  } catch (err) {
    console.error('导入失败:', err)
    if (err?.stack) console.error(err.stack) // 完整堆栈进 console，页面只显示摘要
    return { ok: false, reason: `解析失败：${err?.message || '文件格式不支持'}` }
  }
}

export { ACCEPT_EXTS, ACCEPT_TYPES, ACCEPT_TYPES_IOS }
