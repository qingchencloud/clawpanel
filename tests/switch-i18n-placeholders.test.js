import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { SUPPORTED_LANGS } from '../src/locales/helper.js'
import { BUILTIN_THEME_PACKS } from '../src/lib/theme-packs.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const localesDir = path.join(root, 'src', 'locales')
const NON_CJK_LANGS = ['en', 'vi', 'es', 'pt', 'ru', 'fr', 'de']
const REGEX_PREFIX_WORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'void',
  'delete', 'await', 'yield', 'else', 'do', 'new', 'export', 'default',
])

function collectJsFiles(dir, { excludeLocales = false } = {}) {
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (excludeLocales && full === localesDir) continue
      out.push(...collectJsFiles(full, { excludeLocales }))
    } else if (ent.isFile() && ent.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out.sort()
}

function lineNumberAt(src, index) {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (src.charCodeAt(i) === 10) line++
  }
  return line
}

function skipSimpleString(src, start) {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    i++
    if (src[i - 1] === quote) break
  }
  return i
}

function skipLineComment(src, start) {
  let i = start + 2
  while (i < src.length && src[i] !== '\n') i++
  return i
}

function skipBlockComment(src, start) {
  let i = start + 2
  while (i < src.length) {
    if (src[i] === '*' && src[i + 1] === '/') return i + 2
    i++
  }
  return i
}

function skipRegexLiteral(src, start) {
  let i = start + 1
  let inClass = false
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') {
      inClass = true
      i++
      continue
    }
    if (ch === ']' && inClass) {
      inClass = false
      i++
      continue
    }
    if (ch === '/' && !inClass) {
      i++
      while (i < src.length && /[a-z]/i.test(src[i])) i++
      break
    }
    if (ch === '\n') break
    i++
  }
  return i
}

function skipWsAndComments(src, start) {
  let i = start
  while (i < src.length) {
    if (/\s/.test(src[i])) i++
    else if (src[i] === '/' && src[i + 1] === '/') i = skipLineComment(src, i)
    else if (src[i] === '/' && src[i + 1] === '*') i = skipBlockComment(src, i)
    else break
  }
  return i
}

function skipTemplateLiteral(src, start) {
  let i = start + 1
  const tplStack = []
  const advanceBody = () => {
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2
        continue
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        i += 2
        tplStack.push(1)
        return
      }
      if (src[i] === '`') {
        i++
        return
      }
      i++
    }
  }
  advanceBody()
  let canRegex = true
  while (i < src.length && tplStack.length > 0) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '/' && src[i + 1] === '/') { i = skipLineComment(src, i); continue }
    if (ch === '/' && src[i + 1] === '*') { i = skipBlockComment(src, i); continue }
    if (ch === "'" || ch === '"') { i = skipSimpleString(src, i); canRegex = false; continue }
    if (ch === '`') { i = skipTemplateLiteral(src, i); canRegex = false; continue }
    if (ch === '/' && canRegex) { i = skipRegexLiteral(src, i); canRegex = false; continue }
    if (ch === '{') { tplStack[tplStack.length - 1]++; i++; canRegex = true; continue }
    if (ch === '}') {
      tplStack[tplStack.length - 1]--
      i++
      canRegex = false
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop()
        advanceBody()
      }
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end++
      canRegex = REGEX_PREFIX_WORDS.has(src.slice(i, end))
      i = end
      continue
    }
    if (/[0-9]/.test(ch)) {
      while (i < src.length && /[0-9.xXa-fA-Fn_]/.test(src[i])) i++
      canRegex = false
      continue
    }
    canRegex = '([,;:=!&|?+-*/%^~<>'.includes(ch)
    i++
  }
  return i
}

function readBalancedArgs(src, openParenIdx) {
  let i = openParenIdx + 1
  let parenDepth = 1
  let braceDepth = 0
  let bracketDepth = 0
  let canRegex = true
  const args = []
  let argStart = i

  while (i < src.length && parenDepth > 0) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && src[i + 1] === '/') { i = skipLineComment(src, i); continue }
    if (ch === '/' && src[i + 1] === '*') { i = skipBlockComment(src, i); continue }
    if (ch === "'" || ch === '"') { i = skipSimpleString(src, i); canRegex = false; continue }
    if (ch === '`') { i = skipTemplateLiteral(src, i); canRegex = false; continue }
    if (ch === '/' && canRegex) { i = skipRegexLiteral(src, i); canRegex = false; continue }

    if (ch === '(') {
      parenDepth++
      canRegex = true
    } else if (ch === ')') {
      parenDepth--
      if (parenDepth === 0) {
        args.push(src.slice(argStart, i))
        break
      }
      canRegex = false
    } else if (ch === '{') {
      braceDepth++
      canRegex = true
    } else if (ch === '}') {
      braceDepth--
      canRegex = false
    } else if (ch === '[') {
      bracketDepth++
      canRegex = true
    } else if (ch === ']') {
      bracketDepth--
      canRegex = false
    } else if (ch === ',' && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      args.push(src.slice(argStart, i))
      argStart = i + 1
      canRegex = true
    } else if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end++
      canRegex = REGEX_PREFIX_WORDS.has(src.slice(i, end))
      i = end
      continue
    } else if (/[0-9]/.test(ch)) {
      while (i < src.length && /[0-9.xXa-fA-Fn_]/.test(src[i])) i++
      canRegex = false
      continue
    } else {
      canRegex = '([,;:=!&|?+-*/%^~<>'.includes(ch)
    }
    i++
  }
  return args
}

function extractTopLevelObjectKeys(objExpr) {
  const trimmed = String(objExpr || '').trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  const body = trimmed.slice(1, -1)
  const keys = new Set()
  const entries = []
  let i = 0
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0
  let canRegex = true
  let entryStart = 0

  while (i < body.length) {
    const ch = body[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && body[i + 1] === '/') { i = skipLineComment(body, i); continue }
    if (ch === '/' && body[i + 1] === '*') { i = skipBlockComment(body, i); continue }
    if (ch === "'" || ch === '"') { i = skipSimpleString(body, i); canRegex = false; continue }
    if (ch === '`') { i = skipTemplateLiteral(body, i); canRegex = false; continue }
    if (ch === '/' && canRegex) { i = skipRegexLiteral(body, i); canRegex = false; continue }
    if (ch === '(') { parenDepth++; canRegex = true }
    else if (ch === ')') { parenDepth--; canRegex = false }
    else if (ch === '{') { braceDepth++; canRegex = true }
    else if (ch === '}') { braceDepth--; canRegex = false }
    else if (ch === '[') { bracketDepth++; canRegex = true }
    else if (ch === ']') { bracketDepth--; canRegex = false }
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      entries.push(body.slice(entryStart, i))
      entryStart = i + 1
      canRegex = true
    } else {
      canRegex = '([,;:=!&|?+-*/%^~<>'.includes(ch)
    }
    i++
  }
  entries.push(body.slice(entryStart))

  for (const rawEntry of entries) {
    let entry = rawEntry.trim()
    while (entry.startsWith('//') || entry.startsWith('/*')) {
      const nextIdx = skipWsAndComments(entry, 0)
      entry = entry.slice(nextIdx).trim()
    }
    if (!entry) continue
    const colonMatch = entry.match(/^(?:(['"])([A-Za-z0-9_$]+)\1|([A-Za-z_$][A-Za-z0-9_$]*))\s*:/)
    if (colonMatch) {
      keys.add(colonMatch[2] || colonMatch[3])
      continue
    }
    const shorthandMatch = entry.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*\/\/.*)?$/)
    if (shorthandMatch) {
      keys.add(shorthandMatch[1])
    }
  }
  return keys
}

/**
 * 扫描 JS 源码中所有静态字面量 t('ns.key', ...) 调用（完整处理正则字面量与模板插值 ${...}）。
 */
function scanStaticTranslateCalls(src) {
  const calls = []
  let i = 0
  const tplStack = []
  let canRegex = true
  const len = src.length

  const advanceTemplateBody = () => {
    while (i < len) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === '$' && src[i + 1] === '{') {
        i += 2
        tplStack.push(1)
        canRegex = true
        return
      }
      if (src[i] === '`') {
        i++
        canRegex = false
        return
      }
      i++
    }
  }

  while (i < len) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && src[i + 1] === '/') { i = skipLineComment(src, i); continue }
    if (ch === '/' && src[i + 1] === '*') { i = skipBlockComment(src, i); continue }
    if (ch === "'" || ch === '"') { i = skipSimpleString(src, i); canRegex = false; continue }
    if (ch === '`') { i++; advanceTemplateBody(); continue }
    if (ch === '/' && canRegex) { i = skipRegexLiteral(src, i); canRegex = false; continue }

    if (tplStack.length > 0) {
      if (ch === '{') { tplStack[tplStack.length - 1]++; i++; canRegex = true; continue }
      if (ch === '}') {
        tplStack[tplStack.length - 1]--
        i++
        canRegex = false
        if (tplStack[tplStack.length - 1] === 0) {
          tplStack.pop()
          advanceTemplateBody()
        }
        continue
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < len && /[A-Za-z0-9_$]/.test(src[end])) end++
      const word = src.slice(i, end)
      const prev = i > 0 ? src[i - 1] : ''
      if (word === 't' && !/[A-Za-z0-9_$.]/.test(prev)) {
        const afterT = skipWsAndComments(src, end)
        if (src[afterT] === '(') {
          const args = readBalancedArgs(src, afterT)
          const firstArg = (args[0] || '').trim()
          const keyMatch = firstArg.match(/^(['"`])([A-Za-z0-9_]+(?:\.[A-Za-z0-9_-]+)+)\1$/)
          if (keyMatch) {
            calls.push({
              fullKey: keyMatch[2],
              line: lineNumberAt(src, i),
              paramsArg: args[1] ?? '',
            })
          }
        }
      }
      canRegex = REGEX_PREFIX_WORDS.has(word)
      i = end
      continue
    }

    if (/[0-9]/.test(ch)) {
      while (i < len && /[0-9.xXa-fA-Fn_]/.test(src[i])) i++
      canRegex = false
      continue
    }

    canRegex = '([,;:=!&|?+-*/%^~<>{'.includes(ch)
    i++
  }
  return calls
}

function extractPlaceholders(text) {
  return [...String(text || '').matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1])
}

function flattenDict(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenDict(v, key, out)
    else out[key] = v
  }
  return out
}

function loadAllLocales() {
  const dicts = {}
  const flats = {}
  for (const lang of SUPPORTED_LANGS) {
    const file = path.join(localesDir, `${lang}.json`)
    assert.ok(fs.existsSync(file), `缺少语言包: ${lang}.json`)
    dicts[lang] = JSON.parse(fs.readFileSync(file, 'utf8'))
    flats[lang] = flattenDict(dicts[lang])
  }
  return { dicts, flats }
}

test('src/pages 与 src/components 中所有 t("sw.*") 调用均包含完整占位符参数', () => {
  const zhSw = JSON.parse(fs.readFileSync(path.join(localesDir, 'zh-CN.json'), 'utf8')).sw
  assert.ok(zhSw && typeof zhSw === 'object', 'zh-CN.json 缺少 sw 命名空间')

  const files = [
    ...collectJsFiles(path.join(root, 'src', 'pages')),
    ...collectJsFiles(path.join(root, 'src', 'components')),
  ]
  assert.ok(files.length > 0)

  const missingKeys = []
  const missingParams = []
  let checkedCalls = 0

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    const rel = path.relative(root, file)
    for (const call of scanStaticTranslateCalls(src)) {
      if (!call.fullKey.startsWith('sw.')) continue
      const swKey = call.fullKey.slice(3)
      checkedCalls++
      const template = zhSw[swKey]
      if (typeof template !== 'string') {
        missingKeys.push(`${rel}:${call.line} -> ${call.fullKey}`)
        continue
      }
      const required = extractPlaceholders(template)
      if (!required.length) continue
      const provided = extractTopLevelObjectKeys(call.paramsArg)
      if (!provided) {
        missingParams.push(`${rel}:${call.line} -> ${call.fullKey} 缺少参数对象 (需要: ${required.join(', ')})`)
        continue
      }
      const missing = required.filter(name => !provided.has(name))
      if (missing.length) {
        missingParams.push(`${rel}:${call.line} -> ${call.fullKey} 缺少参数 [${missing.join(', ')}]`)
      }
    }
  }

  assert.ok(checkedCalls >= 500, `扫描到的 sw.* 调用数量异常偏低: ${checkedCalls}`)
  assert.deepEqual(missingKeys, [], `存在未定义的 sw.* 文案键:\n${missingKeys.join('\n')}`)
  assert.deepEqual(missingParams, [], `存在缺少占位符参数的 t('sw.*') 调用:\n${missingParams.join('\n')}`)
})

test('全站 src/ 中所有静态 t(...) 调用在 11 国语言包中零缺失', () => {
  const { flats } = loadAllLocales()
  const files = collectJsFiles(path.join(root, 'src'), { excludeLocales: true })
  assert.ok(files.length > 0)

  const missingByCall = []
  let totalCalls = 0

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    const rel = path.relative(root, file)
    for (const call of scanStaticTranslateCalls(src)) {
      totalCalls++
      for (const lang of SUPPORTED_LANGS) {
        const val = flats[lang][call.fullKey]
        if (typeof val !== 'string' || val.trim() === '') {
          missingByCall.push(`${rel}:${call.line} [${lang}] -> ${call.fullKey}`)
          break
        }
      }
    }
  }

  assert.ok(totalCalls >= 5000, `扫描到的全站静态 t() 调用数量异常偏低: ${totalCalls}`)
  assert.deepEqual(missingByCall, [], `存在未定义或空值 t() 调用:\n${missingByCall.join('\n')}`)
})

test('11 国语言包全命名空间键对齐、非空、占位符零漂移且外语包零中文残留', () => {
  const langFiles = fs.readdirSync(localesDir).filter(name => name.endsWith('.json'))
  assert.equal(langFiles.length, SUPPORTED_LANGS.length, `语言文件数量异常: ${langFiles.length}`)

  const { flats } = loadAllLocales()
  const zhFlat = flats['zh-CN']
  const issues = []

  for (const [key, zhVal] of Object.entries(zhFlat)) {
    const zhPhs = [...new Set(extractPlaceholders(zhVal))].sort()
    const zhNonEmpty = typeof zhVal === 'string' && zhVal.trim().length > 0

    for (const lang of SUPPORTED_LANGS) {
      const targetVal = flats[lang][key]
      if (typeof targetVal !== 'string') {
        issues.push(`${lang}: 缺失键 ${key}`)
        continue
      }
      if (zhNonEmpty && targetVal.trim() === '') {
        issues.push(`${lang}: 空译文 ${key}`)
      }
      const targetPhs = [...new Set(extractPlaceholders(targetVal))].sort()
      if (JSON.stringify(zhPhs) !== JSON.stringify(targetPhs)) {
        issues.push(`${lang}: ${key} 占位符不一致 (zh=${zhPhs.join(',')}, got=${targetPhs.join(',')})`)
      }
      if (NON_CJK_LANGS.includes(lang) && /[\u4e00-\u9fff]/.test(targetVal)) {
        issues.push(`${lang}: ${key} 漏翻中文 -> ${targetVal.slice(0, 60)}`)
      }
    }
  }

  for (const lang of SUPPORTED_LANGS) {
    for (const key of Object.keys(flats[lang])) {
      if (!(key in zhFlat)) {
        issues.push(`${lang}: 存在 zh-CN 中没有的孤立键 ${key}`)
      }
    }
  }

  assert.deepEqual(issues, [], `11 国语言包完整性校验失败:\n${issues.slice(0, 50).join('\n')}`)
})

test('Wave 2 主题包 / 28 应用描述 / 枚举 / 品牌定位 / 缺失键契约全覆盖', () => {
  const { dicts, flats } = loadAllLocales()
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'switch', 'app-catalog.json'), 'utf8'))

  const requiredKeysWithPlaceholders = {
    'setup.notInstalled': [],
    'common.notInstalled': [],
    'common.unsupportedAction': [],
    'common.error.schemaRequired': ['path'],
    'common.error.schemaType': ['actual', 'expected', 'path'],
    'common.error.schemaEnum': ['allowed', 'path'],
    'common.error.schemaMin': ['min', 'path'],
    'common.error.schemaMax': ['max', 'path'],
    'common.error.schemaPattern': ['path'],
    'common.error.schemaLoadFailed': [],
    'common.error.schemaMissingRoot': [],
    'common.error.schemaNoEditableFields': [],
    'common.error.schemaSaveFailed': [],
    'engine.hermesGatewaysLoadFailed': [],
    'agentDetail.thinking': [],
    'agents.labelRuntime': [],
    'chat.imageSizeLimit': [],
    'models.configSavedGwNotRunning': [],
    'services.invalidConfigPrompt': ['action', 'error'],
    'services.invalidConfigTitle': [],
    'services.runDoctorFix': [],
    'services.runningDoctorFix': [],
    'services.doctorFixSuccess': [],
    'services.doctorFixFailed': [],
    'services.invalidConfigDetected': [],
    'services.invalidConfigSummary': [],
    'services.doctorFixDone': [],
    'services.doctorFixManualHint': [],
    'sw.modelPickerAll': [],
    'sw.modelPickerFavorites': [],
    'sw.modelPickerOther': [],
    'sw.modelPickerReasoning': [],
    'sw.modelPickerUnfavorite': [],
    'sw.modelPickerFavorite': [],
    'sw.proxyStopConfirmTitle': [],
    'sw.proxyStopConfirmMsg': ['apps', 'count'],
    'sw.proxyStoppedCardBadge': [],
    'sw.proxyStoppedRecoverBtn': [],
    'sw.portChangedRewriteHint': ['count', 'port'],
    'sw.officialLoginRequiredHint': [],
    'sw.promptsOverwriteConfirmTitle': [],
    'sw.promptsOverwriteConfirmMsg': ['app', 'path'],
    'sw.promptsDeactivateBtn': [],
    'sw.promptsDeactivated': [],
    'sw.clearProgressRecords': [],
    'sw.remoteSwitchDisabledLaunch': [],
    'sw.sessionsSearchEnterHint': [],
    'sw.themePackCustomBadge': [],
    'sw.themePackOfficialAuthor': [],
    'sw.compatCheck_config': [],
    'sw.compatCheck_env': [],
    'sw.compatCheck_protocol': [],
    'sw.compatCheck_stream': [],
  }

  for (const pack of BUILTIN_THEME_PACKS) {
    requiredKeysWithPlaceholders[`sw.themePack_${pack.id}_name`] = []
    requiredKeysWithPlaceholders[`sw.themePack_${pack.id}_tag`] = []
    requiredKeysWithPlaceholders[`sw.themePack_${pack.id}_desc`] = []
    if (pack.badge) requiredKeysWithPlaceholders[`sw.themePack_${pack.id}_badge`] = []
  }

  const installSources = [
    'npm', 'pnpm', 'bun', 'uv', 'pipx', 'pip', 'homebrew',
    'winget', 'windows-store', 'standalone', 'desktop-app', 'managed-runtime', 'unknown',
  ]
  for (const srcId of installSources) {
    requiredKeysWithPlaceholders[`sw.installSource_${srcId}`] = []
  }

  assert.equal(catalog.apps.length, 32, `app-catalog.json 应用数量应为 32，当前为 ${catalog.apps.length}`)
  for (const app of catalog.apps) {
    const key = `sw.catalogDesc_${app.id}`
    requiredKeysWithPlaceholders[key] = []
    assert.equal(flats['zh-CN'][key], app.description, `zh-CN ${key} 应与 app-catalog.json 保持一致`)
  }

  for (const [fullKey, expectedPhs] of Object.entries(requiredKeysWithPlaceholders)) {
    for (const lang of SUPPORTED_LANGS) {
      const val = flats[lang][fullKey]
      assert.equal(typeof val, 'string', `${lang} 缺少必需键: ${fullKey}`)
      assert.ok(val.trim().length > 0, `${lang} 必需键不能为空: ${fullKey}`)
      const phs = [...new Set(extractPlaceholders(val))].sort()
      assert.deepEqual(phs, expectedPhs, `${lang} ${fullKey} 占位符不匹配`)
    }
  }

  // engagement.shareText 升级为 Switch-First 32 款工具控制中心定位
  for (const lang of SUPPORTED_LANGS) {
    const shareText = dicts[lang]?.engagement?.shareText || ''
    assert.ok(shareText.includes('https://claw.qt.cool'), `${lang} engagement.shareText 缺少官网链接`)
    assert.ok(shareText.includes('32'), `${lang} engagement.shareText 应体现 32 款工具统一控制中心定位`)
    assert.doesNotMatch(shareText, /OpenClaw 管理面板|OpenClaw management panel|OpenClaw 管理パネル|OpenClaw 관리 패널/i)
  }
})

test('Switch UI 状态显示、直连模型优先级与智能开终端契约回归守卫', () => {
  const appsJs = fs.readFileSync(path.join(root, 'src', 'pages', 'apps.js'), 'utf8')
  const routerJs = fs.readFileSync(path.join(root, 'src', 'pages', 'router.js'), 'utf8')

  // 1. 真实磁盘资产计数合并 & 规则状态三分法
  assert.match(appsJs, /app\.mcpTotalCount\s*\?\?\s*app\.mcpEnabledCount\s*\?\?\s*0/)
  assert.match(appsJs, /app\.skillsTotalCount\s*\?\?\s*app\.skillsEnabledCount\s*\?\?\s*0/)
  assert.match(appsJs, /sw\.pillGlobalRulesDetected/)
  assert.match(appsJs, /sw\.pillGlobalRulesEmpty/)

  // 2. direct / unmanaged 模式下实时读取磁盘 detectedModel，不被陈旧 binding.activeModelId 遮蔽
  assert.match(appsJs, /app\.liveMode\s*===\s*'router'/)
  assert.match(appsJs, /app\.detectedModel\s*\|\|\s*matched\?\.defaultModel\s*\|\|\s*app\.binding\?\.activeModelId/)

  // 3. 默认配置徽章、严格已安装过滤、以及仅存在真实 binaryPath 且非桌面套件时才显示「开终端」
  assert.match(appsJs, /sw\.badgeReadyDefault/)
  assert.match(appsJs, /Boolean\(a\.installed\)/)
  assert.match(appsJs, /canOpenTerminal\s*=\s*Boolean\(installed\s*&&\s*hasBinaryPath\s*&&\s*!isSuite\)/)
  assert.match(appsJs, /class="sw-inline-pill/)

  // 4. 多账号采集按钮传入 service 占位符
  assert.match(routerJs, /t\(\s*'sw\.accountsCaptureBtn'\s*,\s*\{\s*service:\s*/)
})
