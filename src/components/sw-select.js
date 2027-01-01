/**
 * 零依赖轻量级自定义下拉选择器（sw-select）
 *
 * 设计契约：
 * - 增强容器内所有 `select.sw-select`（跳过已增强或声明 `data-sw-native="1"` 的节点）；
 * - 原生 `<select>` 以 `.sw-select-native-hidden` 无障碍隐藏并保留在原 DOM 位置，确保 `#id.value`、`FormData` 与委托 `change` 事件 100% 兼容；
 * - 弹层 Portal 挂载到 `document.body`（`z-index: 12000`），基于 `getBoundingClientRect()` 自动避让视口底部向上翻转；
 * - 支持 `<option data-icon-app="<appId>">` 渲染本地官方应用图标、`>= 9` 项或 `data-searchable="true"` 自动展示内联搜索框、完整键盘导航（↑/↓/Enter/Escape）与生命周期自动清理。
 */
import { renderAppIcon } from '../lib/switch-app-icons.js'
import { t } from '../lib/i18n.js'

const CHEVRON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>'
const CHECK_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
const SEARCH_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>'

let activeMenuState = null

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function safeT(key, fallback) {
  try {
    const val = t(key)
    return val && val !== key ? val : fallback
  } catch {
    return fallback
  }
}

function getOptionLabel(opt) {
  if (!opt) return ''
  return String(opt.textContent ?? opt.label ?? opt.value ?? '').trim()
}

function getSelectedOption(select) {
  if (!select?.options?.length) return null
  if (select.selectedIndex >= 0 && select.options[select.selectedIndex]) {
    return select.options[select.selectedIndex]
  }
  return Array.from(select.options).find(o => o.value === select.value) || select.options[0] || null
}

function renderIconSlot(appId) {
  if (!appId) return ''
  return `<span class="sw-cselect-ico" aria-hidden="true">${renderAppIcon(appId, '', 16)}</span>`
}

/** 关闭当前任意打开中的 sw-select 弹层，并清理挂载监听 */
export function closeAllSwSelects(restoreFocus = false) {
  if (!activeMenuState) return
  const state = activeMenuState
  activeMenuState = null

  if (state.cleanup) {
    state.cleanup()
  }
  if (state.menuEl && state.menuEl.parentNode) {
    state.menuEl.remove()
  }
  if (state.wrapper) {
    state.wrapper.classList.remove('is-open')
  }
  if (state.trigger) {
    state.trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus && state.trigger.isConnected && !state.trigger.disabled) {
      try {
        state.trigger.focus({ preventScroll: true })
      } catch {
        state.trigger.focus()
      }
    }
  }
}

function positionMenu(trigger, menuEl) {
  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  const pad = 8
  const gap = 4

  const desiredWidth = Math.min(vw - pad * 2, Math.max(180, Math.round(rect.width)))
  menuEl.style.width = `${desiredWidth}px`
  menuEl.style.minWidth = `${Math.min(vw - pad * 2, 180)}px`

  const menuRect = menuEl.getBoundingClientRect()
  const menuHeight = menuRect.height || 240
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

function buildOptionsModel(nativeSelect) {
  const options = Array.from(nativeSelect.options || [])
  return options.map((opt, index) => {
    const parent = opt.parentElement
    const groupLabel = parent && parent.tagName === 'OPTGROUP' ? (parent.label || '') : ''
    return {
      index,
      value: opt.value,
      label: getOptionLabel(opt),
      appId: opt.dataset?.iconApp || '',
      disabled: Boolean(opt.disabled || (parent && parent.tagName === 'OPTGROUP' && parent.disabled)),
      selected: opt.selected || opt.value === nativeSelect.value,
      groupLabel,
    }
  })
}

function enhanceSingleSelect(nativeSelect) {
  if (!nativeSelect || nativeSelect.dataset.swEnhanced === '1') return
  if (nativeSelect.dataset.swNative === '1') return

  // 若存在意外残留的同级包装节点先移除，保持幂等
  const nextEl = nativeSelect.nextElementSibling
  if (nextEl && nextEl.classList?.contains('sw-cselect') && nextEl.dataset.swFor === (nativeSelect.id || '')) {
    nextEl.remove()
  }

  nativeSelect.dataset.swEnhanced = '1'
  nativeSelect.classList.add('sw-select-native-hidden')
  nativeSelect.setAttribute('tabindex', '-1')
  nativeSelect.setAttribute('aria-hidden', 'true')

  const wrapper = document.createElement('div')
  wrapper.className = 'sw-cselect'
  if (nativeSelect.id) wrapper.dataset.swFor = nativeSelect.id

  // 透传原生内联尺寸样式，确保既有工具栏固定宽度与紧凑行高一致
  if (nativeSelect.style.width) wrapper.style.width = nativeSelect.style.width
  if (nativeSelect.style.minWidth) wrapper.style.minWidth = nativeSelect.style.minWidth
  if (nativeSelect.style.maxWidth) wrapper.style.maxWidth = nativeSelect.style.maxWidth
  if (nativeSelect.style.flex) wrapper.style.flex = nativeSelect.style.flex

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'sw-cselect-trigger'
  if (nativeSelect.classList.contains('sw-mono')) trigger.classList.add('sw-mono')
  if (nativeSelect.style.height) trigger.style.height = nativeSelect.style.height
  if (nativeSelect.style.fontSize) trigger.style.fontSize = nativeSelect.style.fontSize

  const ariaLabel = nativeSelect.getAttribute('aria-label') || nativeSelect.getAttribute('title') || ''
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel)
  if (nativeSelect.title) trigger.title = nativeSelect.title
  trigger.setAttribute('aria-haspopup', 'listbox')
  trigger.setAttribute('aria-expanded', 'false')

  wrapper.appendChild(trigger)
  nativeSelect.insertAdjacentElement('afterend', wrapper)

  const syncTrigger = () => {
    const selOpt = getSelectedOption(nativeSelect)
    const label = getOptionLabel(selOpt) || nativeSelect.getAttribute('placeholder') || '—'
    const appId = selOpt?.dataset?.iconApp || ''
    const disabled = Boolean(nativeSelect.disabled)

    trigger.disabled = disabled
    wrapper.classList.toggle('is-disabled', disabled)
    trigger.innerHTML = `
      <span class="sw-cselect-value">
        ${renderIconSlot(appId)}
        <span class="sw-cselect-label">${esc(label)}</span>
      </span>
      <span class="sw-cselect-chevron" aria-hidden="true">${CHEVRON_SVG}</span>
    `
  }

  nativeSelect._swSyncSelect = syncTrigger
  syncTrigger()

  const commitValue = value => {
    if (nativeSelect.disabled) return
    nativeSelect.value = value
    syncTrigger()
    closeAllSwSelects(true)
    nativeSelect.dispatchEvent(new Event('change', { bubbles: true }))
  }

  const openMenu = (initialHighlight = null) => {
    if (nativeSelect.disabled) return
    if (activeMenuState && activeMenuState.nativeSelect === nativeSelect) {
      closeAllSwSelects(false)
      return
    }
    closeAllSwSelects(false)

    const items = buildOptionsModel(nativeSelect)
    const searchable = nativeSelect.dataset.searchable === 'true' || items.length >= 9

    const menuEl = document.createElement('div')
    menuEl.className = 'sw-cselect-menu'
    if (nativeSelect.classList.contains('sw-mono')) menuEl.classList.add('sw-mono')
    menuEl.setAttribute('role', 'listbox')
    if (ariaLabel) menuEl.setAttribute('aria-label', ariaLabel)

    let searchInput = null
    if (searchable) {
      const searchWrap = document.createElement('div')
      searchWrap.className = 'sw-cselect-search-wrap'
      const ph = `${safeT('common.search', '搜索')}...`
      searchWrap.innerHTML = `
        <span class="sw-cselect-search-icon" aria-hidden="true">${SEARCH_SVG}</span>
        <input type="text" class="sw-cselect-search" placeholder="${esc(ph)}" autocomplete="off" spellcheck="false">
      `
      menuEl.appendChild(searchWrap)
      searchInput = searchWrap.querySelector('.sw-cselect-search')
    }

    const listEl = document.createElement('div')
    listEl.className = 'sw-cselect-list'
    menuEl.appendChild(listEl)

    let query = ''
    let filtered = items
    let activeIdx = -1

    const resetActiveIndex = () => {
      if (initialHighlight === 'first') {
        activeIdx = filtered.findIndex(o => !o.disabled)
      } else if (initialHighlight === 'last') {
        for (let i = filtered.length - 1; i >= 0; i--) {
          if (!filtered[i].disabled) { activeIdx = i; break }
        }
      } else {
        const selectedPos = filtered.findIndex(o => o.value === nativeSelect.value && !o.disabled)
        activeIdx = selectedPos >= 0 ? selectedPos : filtered.findIndex(o => !o.disabled)
      }
      initialHighlight = null
    }

    const scrollActiveIntoView = () => {
      if (activeIdx < 0) return
      const el = listEl.querySelector(`[data-opt-pos="${activeIdx}"]`)
      if (el) el.scrollIntoView({ block: 'nearest' })
    }

    const updateActiveClass = () => {
      listEl.querySelectorAll('.sw-cselect-opt').forEach(btn => {
        const pos = Number(btn.dataset.optPos)
        btn.classList.toggle('is-active', pos === activeIdx)
      })
      scrollActiveIntoView()
    }

    const renderList = () => {
      const q = query.trim().toLowerCase()
      filtered = q
        ? items.filter(o =>
            o.label.toLowerCase().includes(q)
            || o.value.toLowerCase().includes(q)
            || o.appId.toLowerCase().includes(q)
          )
        : items

      if (activeIdx >= filtered.length || activeIdx < 0 || filtered[activeIdx]?.disabled) {
        resetActiveIndex()
      }

      if (!filtered.length) {
        listEl.innerHTML = `<div class="sw-cselect-empty">${esc(safeT('common.noData', '暂无匹配项'))}</div>`
        return
      }

      let lastGroup = ''
      const html = []
      filtered.forEach((opt, pos) => {
        if (!q && opt.groupLabel && opt.groupLabel !== lastGroup) {
          lastGroup = opt.groupLabel
          html.push(`<div class="sw-cselect-group">${esc(opt.groupLabel)}</div>`)
        }
        const isSelected = opt.value === nativeSelect.value
        const isActive = pos === activeIdx
        html.push(`
          <button type="button"
            class="sw-cselect-opt ${isSelected ? 'is-selected' : ''} ${isActive ? 'is-active' : ''}"
            role="option"
            aria-selected="${isSelected ? 'true' : 'false'}"
            data-opt-pos="${pos}"
            ${opt.disabled ? 'disabled' : ''}>
            <span class="sw-cselect-opt-main">
              ${renderIconSlot(opt.appId)}
              <span class="sw-cselect-opt-label">${esc(opt.label)}</span>
            </span>
            <span class="sw-cselect-opt-check" aria-hidden="true">${isSelected ? CHECK_SVG : ''}</span>
          </button>
        `)
      })
      listEl.innerHTML = html.join('')
      scrollActiveIntoView()
    }

    const moveActive = delta => {
      if (!filtered.length) return
      let next = activeIdx
      for (let step = 0; step < filtered.length; step++) {
        next = (next + delta + filtered.length) % filtered.length
        if (!filtered[next].disabled) {
          activeIdx = next
          updateActiveClass()
          return
        }
      }
    }

    listEl.addEventListener('mousemove', e => {
      const btn = e.target.closest('.sw-cselect-opt')
      if (!btn || btn.disabled) return
      const pos = Number(btn.dataset.optPos)
      if (Number.isInteger(pos) && pos !== activeIdx) {
        activeIdx = pos
        listEl.querySelectorAll('.sw-cselect-opt').forEach(el => {
          el.classList.toggle('is-active', Number(el.dataset.optPos) === activeIdx)
        })
      }
    })

    listEl.addEventListener('click', e => {
      const btn = e.target.closest('.sw-cselect-opt')
      if (!btn || btn.disabled) return
      const pos = Number(btn.dataset.optPos)
      const opt = filtered[pos]
      if (opt && !opt.disabled) {
        commitValue(opt.value)
      }
    })

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        query = searchInput.value
        activeIdx = -1
        renderList()
      })
    }

    // 挂载并测量定位（先隐藏测量再显式展示，避免闪烁）
    menuEl.style.visibility = 'hidden'
    document.body.appendChild(menuEl)
    renderList()
    positionMenu(trigger, menuEl)
    menuEl.style.visibility = ''

    wrapper.classList.add('is-open')
    trigger.setAttribute('aria-expanded', 'true')

    const onDocPointerDown = e => {
      if (menuEl.contains(e.target) || wrapper.contains(e.target)) return
      closeAllSwSelects(false)
    }

    const onDocKeyDown = e => {
      if (!nativeSelect.isConnected || !trigger.isConnected) {
        closeAllSwSelects(false)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeAllSwSelects(true)
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        moveActive(1)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        moveActive(-1)
        return
      }
      if (e.key === 'Home' && !searchInput?.matches(':focus')) {
        e.preventDefault()
        activeIdx = filtered.findIndex(o => !o.disabled)
        updateActiveClass()
        return
      }
      if (e.key === 'End' && !searchInput?.matches(':focus')) {
        e.preventDefault()
        for (let i = filtered.length - 1; i >= 0; i--) {
          if (!filtered[i].disabled) { activeIdx = i; break }
        }
        updateActiveClass()
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        const picked = activeIdx >= 0 ? filtered[activeIdx] : filtered.find(o => !o.disabled)
        if (picked && !picked.disabled) {
          commitValue(picked.value)
        }
      }
    }

    const onScroll = e => {
      if (!nativeSelect.isConnected) {
        closeAllSwSelects(false)
        return
      }
      if (e.target && menuEl.contains(e.target)) return
      closeAllSwSelects(false)
    }

    const onResize = () => closeAllSwSelects(false)

    // 仅在弹层打开期间监听 DOM 卸载，杜绝局部重绘时 document.body 残留孤立弹层
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          if (!nativeSelect.isConnected || !trigger.isConnected) {
            closeAllSwSelects(false)
          }
        })
      : null
    observer?.observe(document.body, { childList: true, subtree: true })

    document.addEventListener('pointerdown', onDocPointerDown, true)
    document.addEventListener('keydown', onDocKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)

    activeMenuState = {
      nativeSelect,
      wrapper,
      trigger,
      menuEl,
      cleanup: () => {
        observer?.disconnect()
        document.removeEventListener('pointerdown', onDocPointerDown, true)
        document.removeEventListener('keydown', onDocKeyDown, true)
        window.removeEventListener('scroll', onScroll, true)
        window.removeEventListener('resize', onResize)
      },
    }

    if (searchInput) {
      requestAnimationFrame(() => searchInput.focus({ preventScroll: true }))
    }
  }

  trigger.addEventListener('click', () => {
    openMenu()
  })

  trigger.addEventListener('keydown', e => {
    if (activeMenuState?.nativeSelect === nativeSelect) return
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      openMenu(e.key === 'ArrowDown' ? 'first' : null)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      openMenu('last')
    }
  })

  // 外部通过脚本修改 nativeSelect.value 并触发 change，或点击关联 <label> 时保持同步
  nativeSelect.addEventListener('change', syncTrigger)
  nativeSelect.addEventListener('focus', () => {
    if (!trigger.disabled && trigger.isConnected) trigger.focus({ preventScroll: true })
  })
}

/**
 * 增强 root 树内全部 `select.sw-select` 为自定义品牌级下拉控件
 */
export function enhanceSwSelects(root) {
  if (typeof document === 'undefined' || !root) return

  // 若先前打开的弹层所属节点已在局部重绘中被移除，立即清理
  if (activeMenuState && (!activeMenuState.nativeSelect?.isConnected || !activeMenuState.trigger?.isConnected)) {
    closeAllSwSelects(false)
  }

  const selects = []
  if (root.matches?.('select.sw-select')) selects.push(root)
  if (typeof root.querySelectorAll === 'function') {
    selects.push(...root.querySelectorAll('select.sw-select'))
  }
  for (const sel of selects) {
    enhanceSingleSelect(sel)
  }
}
