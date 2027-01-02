/**
 * 可搜索、按模型家族分组、支持常用收藏置顶的模型选择器（model-picker）
 *
 * 设计契约：
 * - 渲染真实 `<input class="sw-input sw-mono">`（保留传入 `id`，现有 DOM `.value` 查询零破坏）+ 右侧弹出选择器按钮；
 * - 弹层 Portal 到 `document.body`（`z-index: 12000`），自动避让视口边界翻转；
 * - 支持关键词搜索、按家族标签过滤（`全部 / ★ 常用 / Claude / GPT / o / Gemini / DeepSeek / Qwen / Kimi / Grok / 其他`）、`localStorage` 收藏置顶、上下文长度（如 `200K`）与推理徽章展示；
 * - 在输入框按 `Enter` 立即确认自定义模型 ID 并触发 `onChange(val)`。
 */
import { closeAllSwSelects } from './sw-select.js'
import { t, getLang } from '../lib/i18n.js'

const FAV_STORAGE_KEY = 'clawpanel_fav_models_v1'

const CHEVRON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>'
const SEARCH_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>'

const FAMILY_DEFS = [
  { id: 'all', labelKey: 'sw.modelPickerAll', zh: '全部', en: 'All' },
  { id: 'fav', labelKey: 'sw.modelPickerFavorites', zh: '★ 常用', en: '★ Favorites' },
  { id: 'claude', label: 'Claude' },
  { id: 'gpt', label: 'GPT / o' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'qwen', label: 'Qwen' },
  { id: 'kimi', label: 'Kimi' },
  { id: 'grok', label: 'Grok' },
  { id: 'other', labelKey: 'sw.modelPickerOther', zh: '其他', en: 'Other' },
]

let activePickerClose = null

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isZhLocale() {
  try {
    return String(getLang() || '').toLowerCase().startsWith('zh')
  } catch {
    return false
  }
}

function safeT(key, fallback) {
  try {
    const val = t(key)
    return val && val !== key ? val : fallback
  } catch {
    return fallback
  }
}

function resolveFamilyLabel(def) {
  if (def.label) return def.label
  const fb = isZhLocale() ? def.zh : def.en
  return safeT(def.labelKey, fb)
}

function readFavorites() {
  try {
    const raw = localStorage.getItem(FAV_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.map(x => String(x || '').trim()).filter(Boolean) : [])
  } catch {
    return new Set()
  }
}

function writeFavorites(set) {
  try {
    localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(Array.from(set)))
  } catch {
    // 忽略沙盒或隐私模式下的存储限制
  }
}

function detectFamily(id, name = '') {
  const s = `${id} ${name}`.toLowerCase()
  if (/claude|anthropic|sonnet|opus|haiku/.test(s)) return 'claude'
  if (/(?:^|[/._\-\s])(?:gpt|chatgpt|codex|o[134](?:$|[/._\-\s]))/.test(s)) return 'gpt'
  if (/gemini|gemma/.test(s)) return 'gemini'
  if (/deepseek/.test(s)) return 'deepseek'
  if (/qwen|qwq|qvq/.test(s)) return 'qwen'
  if (/kimi|moonshot/.test(s)) return 'kimi'
  if (/grok/.test(s)) return 'grok'
  return 'other'
}

function formatContextWindow(val) {
  if (val === null || val === undefined || val === '') return ''
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return ''
    if (/[km]$/i.test(trimmed)) return trimmed.toUpperCase()
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed <= 0) return trimmed
    val = parsed
  }
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1000000) {
    if (n === 1048576 || n % 1000000 === 0) return `${Math.round(n / 1000000)}M`
    return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`
  }
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`
  if (n >= 1000) return `${Math.round(n / 1000)}K`
  return String(n)
}

function normalizeModels(list) {
  const byId = new Map()
  for (const raw of Array.isArray(list) ? list : []) {
    const item = typeof raw === 'string'
      ? { id: raw }
      : (raw && typeof raw === 'object' ? raw : null)
    const id = String(item?.id ?? '').trim()
    if (!id) continue

    const name = String(item.name ?? '').trim()
    const ctxRaw = item.contextWindow ?? item.context_window ?? item.maxContextTokens ?? null
    const contextBadge = formatContextWindow(ctxRaw)
    const reasoning = Boolean(item.reasoning)
    const family = detectFamily(id, name)

    const existing = byId.get(id)
    if (existing) {
      byId.set(id, {
        id,
        name: existing.name || name,
        contextBadge: existing.contextBadge || contextBadge,
        reasoning: existing.reasoning || reasoning,
        family: existing.family,
      })
    } else {
      byId.set(id, { id, name, contextBadge, reasoning, family })
    }
  }
  return Array.from(byId.values())
}

function positionMenu(anchorEl, menuEl) {
  const rect = anchorEl.getBoundingClientRect()
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  const pad = 8
  const gap = 4

  const desiredWidth = Math.min(vw - pad * 2, Math.max(320, Math.min(460, Math.round(rect.width))))
  menuEl.style.width = `${desiredWidth}px`

  const menuRect = menuEl.getBoundingClientRect()
  const menuHeight = menuRect.height || 340
  const spaceBelow = vh - rect.bottom - pad - gap
  const spaceAbove = rect.top - pad - gap

  const openUp = menuHeight > spaceBelow && spaceAbove > spaceBelow
  let top = openUp
    ? Math.max(pad, rect.top - menuHeight - gap)
    : Math.min(vh - menuHeight - pad, rect.bottom + gap)
  if (top < pad) top = pad

  let left = rect.left
  if (left + desiredWidth > vw - pad) {
    left = vw - desiredWidth - pad
  }
  if (left < pad) left = pad

  menuEl.style.left = `${Math.round(left)}px`
  menuEl.style.top = `${Math.round(top)}px`
  menuEl.classList.toggle('is-flipped', openUp)
}

/**
 * 在 hostEl 中挂载支持搜索、家族筛选与收藏置顶的模型选择器
 */
export function mountModelPicker(hostEl, options = {}) {
  if (!hostEl) {
    return {
      getValue: () => String(options.value ?? ''),
      setValue: () => {},
      setModels: () => {},
      destroy: () => {},
    }
  }

  const {
    id = '',
    value = '',
    models = [],
    placeholder = '',
    onChange = null,
    onInput = null,
    compact = false,
  } = options

  let normalizedModels = normalizeModels(models)
  let currentValue = String(value ?? '')
  let destroyed = false
  let menuState = null
  let suppressDomChange = false
  let lastEnterValue = null

  const rootEl = document.createElement('div')
  rootEl.className = `sw-mpicker${compact ? ' is-compact' : ''}`

  const inputEl = document.createElement('input')
  inputEl.type = 'text'
  inputEl.className = 'sw-input sw-mono sw-mpicker-input'
  if (id) inputEl.id = id
  inputEl.value = currentValue
  if (placeholder) inputEl.placeholder = placeholder
  inputEl.autocomplete = 'off'
  inputEl.spellcheck = false

  const btnEl = document.createElement('button')
  btnEl.type = 'button'
  btnEl.className = 'sw-mpicker-btn'
  btnEl.setAttribute('aria-haspopup', 'listbox')
  btnEl.setAttribute('aria-expanded', 'false')
  btnEl.title = safeT('sw.fieldModel', '选择模型')
  btnEl.innerHTML = CHEVRON_SVG

  rootEl.appendChild(inputEl)
  rootEl.appendChild(btnEl)
  hostEl.innerHTML = ''
  hostEl.appendChild(rootEl)

  const closeMenu = (restoreFocus = false) => {
    if (!menuState) return
    const st = menuState
    menuState = null
    if (activePickerClose === closeMenu) activePickerClose = null
    st.cleanup?.()
    st.menuEl?.remove()
    rootEl.classList.remove('is-open')
    btnEl.setAttribute('aria-expanded', 'false')
    if (restoreFocus && inputEl.isConnected) {
      try {
        inputEl.focus({ preventScroll: true })
      } catch {
        inputEl.focus()
      }
    }
  }

  const selectModel = (modelId, notifyDom = true) => {
    const next = String(modelId ?? '').trim()
    currentValue = next
    lastEnterValue = null
    inputEl.value = next
    closeMenu(true)
    if (notifyDom) {
      suppressDomChange = true
      try {
        inputEl.dispatchEvent(new Event('input', { bubbles: true }))
        inputEl.dispatchEvent(new Event('change', { bubbles: true }))
      } finally {
        suppressDomChange = false
      }
    }
    onChange?.(next)
  }

  const refreshOpenMenu = () => {
    menuState?.renderContent?.()
  }

  const openMenu = () => {
    if (destroyed) return
    if (menuState) {
      closeMenu(false)
      return
    }
    closeAllSwSelects(false)
    if (activePickerClose && activePickerClose !== closeMenu) {
      activePickerClose(false)
    }
    activePickerClose = closeMenu

    const menuEl = document.createElement('div')
    menuEl.className = 'sw-mpicker-menu'
    menuEl.setAttribute('role', 'listbox')

    const searchWrap = document.createElement('div')
    searchWrap.className = 'sw-mpicker-search-wrap'
    const searchPh = `${safeT('common.search', '搜索')} ID / Name...`
    searchWrap.innerHTML = `
      <span class="sw-cselect-search-icon" aria-hidden="true">${SEARCH_SVG}</span>
      <input type="text" class="sw-cselect-search sw-mpicker-search" placeholder="${esc(searchPh)}" autocomplete="off" spellcheck="false">
    `

    const familiesEl = document.createElement('div')
    familiesEl.className = 'sw-mpicker-families'

    const listEl = document.createElement('div')
    listEl.className = 'sw-mpicker-list'

    menuEl.appendChild(searchWrap)
    menuEl.appendChild(familiesEl)
    menuEl.appendChild(listEl)

    const searchInput = searchWrap.querySelector('.sw-mpicker-search')
    let query = ''
    let activeFamily = 'all'
    let activeIdx = -1
    let displayed = []

    const getOrderedModels = favs => {
      const starred = []
      const rest = []
      for (const m of normalizedModels) {
        if (favs.has(m.id)) starred.push(m)
        else rest.push(m)
      }
      return [...starred, ...rest]
    }

    const scrollActiveIntoView = () => {
      if (activeIdx < 0) return
      const el = listEl.querySelector(`[data-mp-pos="${activeIdx}"]`)
      if (el) el.scrollIntoView({ block: 'nearest' })
    }

    const renderContent = () => {
      const favs = readFavorites()
      const ordered = getOrderedModels(favs)
      const presentFamilies = new Set(ordered.map(m => m.family))
      const hasFavs = ordered.some(m => favs.has(m.id))

      const visibleFamilies = FAMILY_DEFS.filter(f => {
        if (f.id === 'all') return ordered.length > 0
        if (f.id === 'fav') return hasFavs
        return presentFamilies.has(f.id)
      })

      if (activeFamily !== 'all' && !visibleFamilies.some(f => f.id === activeFamily)) {
        activeFamily = 'all'
      }

      familiesEl.style.display = visibleFamilies.length > 1 ? 'flex' : 'none'
      familiesEl.innerHTML = visibleFamilies.map(f => `
        <button type="button"
          class="sw-mpicker-family ${activeFamily === f.id ? 'is-active' : ''}"
          data-mp-family="${esc(f.id)}">${esc(resolveFamilyLabel(f))}</button>
      `).join('')

      const q = query.trim().toLowerCase()
      displayed = ordered.filter(m => {
        if (activeFamily === 'fav' && !favs.has(m.id)) return false
        if (activeFamily !== 'all' && activeFamily !== 'fav' && m.family !== activeFamily) return false
        if (!q) return true
        return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
      })

      if (activeIdx >= displayed.length) activeIdx = displayed.length - 1
      if (activeIdx < 0 && displayed.length) {
        const curPos = displayed.findIndex(m => m.id === currentValue)
        activeIdx = curPos >= 0 ? curPos : 0
      }

      if (!displayed.length) {
        const emptyText = safeT('common.noData', isZhLocale() ? '暂无匹配模型' : 'No matching models')
        listEl.innerHTML = `<div class="sw-cselect-empty">${esc(emptyText)}</div>`
        return
      }

      const reasonLabel = safeT('sw.modelPickerReasoning', isZhLocale() ? '推理' : 'Reasoning')
      const unfavLabel = safeT('sw.modelPickerUnfavorite', isZhLocale() ? '取消收藏' : 'Remove favorite')
      const favLabel = safeT('sw.modelPickerFavorite', isZhLocale() ? '收藏常用' : 'Add to favorites')

      listEl.innerHTML = displayed.map((m, pos) => {
        const isFav = favs.has(m.id)
        const isSelected = m.id === currentValue
        const isActive = pos === activeIdx
        const showSubName = m.name && m.name.toLowerCase() !== m.id.toLowerCase()
        const starTip = isFav ? unfavLabel : favLabel
        return `
          <div class="sw-mpicker-item ${isSelected ? 'is-selected' : ''} ${isActive ? 'is-active' : ''}"
            role="option"
            aria-selected="${isSelected ? 'true' : 'false'}"
            data-mp-pos="${pos}">
            <div class="sw-mpicker-item-main">
              <div class="sw-mpicker-item-top">
                <span class="sw-mpicker-item-id sw-mono">${esc(m.id)}</span>
                ${m.contextBadge ? `<span class="sw-mpicker-badge sw-mono">${esc(m.contextBadge)}</span>` : ''}
                ${m.reasoning ? `<span class="sw-mpicker-badge is-reason">${esc(reasonLabel)}</span>` : ''}
              </div>
              ${showSubName ? `<div class="sw-mpicker-item-name">${esc(m.name)}</div>` : ''}
            </div>
            <button type="button"
              class="sw-mpicker-star ${isFav ? 'is-fav' : ''}"
              data-mp-star="${esc(m.id)}"
              aria-label="${esc(starTip)}"
              title="${esc(starTip)}">${isFav ? '★' : '☆'}</button>
          </div>
        `
      }).join('')
      scrollActiveIntoView()
    }

    searchInput.addEventListener('input', () => {
      query = searchInput.value
      activeIdx = -1
      renderContent()
    })

    familiesEl.addEventListener('click', e => {
      const pill = e.target.closest('[data-mp-family]')
      if (!pill) return
      activeFamily = pill.dataset.mpFamily
      activeIdx = 0
      renderContent()
    })

    listEl.addEventListener('mousemove', e => {
      const row = e.target.closest('.sw-mpicker-item')
      if (!row) return
      const pos = Number(row.dataset.mpPos)
      if (Number.isInteger(pos) && pos !== activeIdx) {
        activeIdx = pos
        listEl.querySelectorAll('.sw-mpicker-item').forEach(el => {
          el.classList.toggle('is-active', Number(el.dataset.mpPos) === activeIdx)
        })
      }
    })

    listEl.addEventListener('click', e => {
      const starBtn = e.target.closest('[data-mp-star]')
      if (starBtn) {
        e.stopPropagation()
        const mid = starBtn.dataset.mpStar
        const favs = readFavorites()
        if (favs.has(mid)) favs.delete(mid)
        else favs.add(mid)
        writeFavorites(favs)
        renderContent()
        return
      }
      const row = e.target.closest('.sw-mpicker-item')
      if (!row) return
      const pos = Number(row.dataset.mpPos)
      const picked = displayed[pos]
      if (picked) {
        selectModel(picked.id)
      }
    })

    menuEl.style.visibility = 'hidden'
    document.body.appendChild(menuEl)
    renderContent()
    positionMenu(rootEl, menuEl)
    menuEl.style.visibility = ''

    rootEl.classList.add('is-open')
    btnEl.setAttribute('aria-expanded', 'true')

    const onDocPointerDown = e => {
      if (menuEl.contains(e.target) || rootEl.contains(e.target)) return
      closeMenu(false)
    }

    const onDocKeyDown = e => {
      if (!rootEl.isConnected) {
        closeMenu(false)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
        return
      }
      if (e.key === 'ArrowDown' && displayed.length) {
        e.preventDefault()
        e.stopPropagation()
        activeIdx = (activeIdx + 1 + displayed.length) % displayed.length
        listEl.querySelectorAll('.sw-mpicker-item').forEach(el => {
          el.classList.toggle('is-active', Number(el.dataset.mpPos) === activeIdx)
        })
        scrollActiveIntoView()
        return
      }
      if (e.key === 'ArrowUp' && displayed.length) {
        e.preventDefault()
        e.stopPropagation()
        activeIdx = (activeIdx - 1 + displayed.length) % displayed.length
        listEl.querySelectorAll('.sw-mpicker-item').forEach(el => {
          el.classList.toggle('is-active', Number(el.dataset.mpPos) === activeIdx)
        })
        scrollActiveIntoView()
        return
      }
      if (e.key === 'Enter' && menuEl.contains(document.activeElement)) {
        e.preventDefault()
        e.stopPropagation()
        const picked = activeIdx >= 0 ? displayed[activeIdx] : displayed[0]
        if (picked) {
          selectModel(picked.id)
        } else if (query.trim()) {
          selectModel(query.trim())
        }
      }
    }

    const onScroll = e => {
      if (!rootEl.isConnected) {
        closeMenu(false)
        return
      }
      if (e.target && menuEl.contains(e.target)) return
      closeMenu(false)
    }

    const onResize = () => closeMenu(false)

    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          if (!rootEl.isConnected) closeMenu(false)
        })
      : null
    observer?.observe(document.body, { childList: true, subtree: true })

    document.addEventListener('pointerdown', onDocPointerDown, true)
    document.addEventListener('keydown', onDocKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)

    menuState = {
      menuEl,
      renderContent,
      cleanup: () => {
        observer?.disconnect()
        document.removeEventListener('pointerdown', onDocPointerDown, true)
        document.removeEventListener('keydown', onDocKeyDown, true)
        window.removeEventListener('scroll', onScroll, true)
        window.removeEventListener('resize', onResize)
      },
    }

    requestAnimationFrame(() => searchInput.focus({ preventScroll: true }))
  }

  const onInputEvt = () => {
    lastEnterValue = null
    currentValue = inputEl.value
    onInput?.(currentValue)
  }

  const onChangeEvt = () => {
    if (suppressDomChange) return
    const next = inputEl.value.trim()
    currentValue = next
    if (lastEnterValue !== null && lastEnterValue === next) {
      lastEnterValue = null
      return
    }
    lastEnterValue = null
    onChange?.(currentValue)
  }

  const onKeyDownEvt = e => {
    if (e.key === 'Enter') {
      e.preventDefault()
      const val = inputEl.value.trim()
      currentValue = val
      lastEnterValue = val
      inputEl.value = val
      closeMenu(false)
      onChange?.(val)
    } else if (e.key === 'ArrowDown' && !menuState) {
      e.preventDefault()
      openMenu()
    }
  }

  const onBtnClick = () => openMenu()

  inputEl.addEventListener('input', onInputEvt)
  inputEl.addEventListener('change', onChangeEvt)
  inputEl.addEventListener('keydown', onKeyDownEvt)
  btnEl.addEventListener('click', onBtnClick)

  return {
    getValue: () => inputEl.value,
    setValue: v => {
      currentValue = String(v ?? '')
      inputEl.value = currentValue
      refreshOpenMenu()
    },
    setModels: list => {
      normalizedModels = normalizeModels(list)
      refreshOpenMenu()
    },
    destroy: () => {
      if (destroyed) return
      destroyed = true
      closeMenu(false)
      inputEl.removeEventListener('input', onInputEvt)
      inputEl.removeEventListener('change', onChangeEvt)
      inputEl.removeEventListener('keydown', onKeyDownEvt)
      btnEl.removeEventListener('click', onBtnClick)
      rootEl.remove()
    },
  }
}
