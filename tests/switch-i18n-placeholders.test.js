import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const localesDir = path.join(root, 'src', 'locales')

function collectJsFiles(dir) {
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...collectJsFiles(full))
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full)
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

function skipString(src, start) {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i += 2
      let exprDepth = 1
      while (i < src.length && exprDepth > 0) {
        const inner = src[i]
        if (inner === "'" || inner === '"' || inner === '`') {
          i = skipString(src, i)
        } else if (inner === '/' && src[i + 1] === '/') {
          i = skipLineComment(src, i)
        } else if (inner === '/' && src[i + 1] === '*') {
          i = skipBlockComment(src, i)
        } else {
          if (inner === '{') exprDepth++
          else if (inner === '}') exprDepth--
          i++
        }
      }
      continue
    }
    i++
    if (ch === quote) break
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

function readBalancedArgs(src, openParenIdx) {
  let i = openParenIdx + 1
  let parenDepth = 1
  let braceDepth = 0
  let bracketDepth = 0
  const args = []
  let argStart = i

  while (i < src.length && parenDepth > 0) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(src, i)
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i = skipLineComment(src, i)
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i = skipBlockComment(src, i)
      continue
    }
    if (ch === '(') parenDepth++
    else if (ch === ')') {
      parenDepth--
      if (parenDepth === 0) {
        args.push(src.slice(argStart, i))
        break
      }
    } else if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (ch === ',' && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      args.push(src.slice(argStart, i))
      argStart = i + 1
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
  let entryStart = 0

  while (i < body.length) {
    const ch = body[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(body, i)
      continue
    }
    if (ch === '/' && body[i + 1] === '/') {
      i = skipLineComment(body, i)
      continue
    }
    if (ch === '/' && body[i + 1] === '*') {
      i = skipBlockComment(body, i)
      continue
    }
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    else if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      entries.push(body.slice(entryStart, i))
      entryStart = i + 1
    }
    i++
  }
  entries.push(body.slice(entryStart))

  for (const rawEntry of entries) {
    let entry = rawEntry.trim()
    // 剥离条目开头的注释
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

function findSwTranslateCalls(src) {
  const calls = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(src, i)
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i = skipLineComment(src, i)
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i = skipBlockComment(src, i)
      continue
    }
    if (ch === 't') {
      const prev = i > 0 ? src[i - 1] : ''
      const isIdentPrev = /[A-Za-z0-9_$.]/.test(prev)
      if (!isIdentPrev) {
        const afterT = skipWsAndComments(src, i + 1)
        if (src[afterT] === '(') {
          const args = readBalancedArgs(src, afterT)
          const firstArg = (args[0] || '').trim()
          const keyMatch = firstArg.match(/^(['"`])sw\.([A-Za-z0-9_]+)\1$/)
          if (keyMatch) {
            calls.push({
              key: keyMatch[2],
              line: lineNumberAt(src, i),
              paramsArg: args[1] ?? '',
            })
          }
        }
      }
    }
    i++
  }
  return calls
}

function extractPlaceholders(text) {
  return [...String(text || '').matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(m => m[1])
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
    const calls = findSwTranslateCalls(src)
    for (const call of calls) {
      checkedCalls++
      const template = zhSw[call.key]
      if (typeof template !== 'string') {
        missingKeys.push(`${rel}:${call.line} -> sw.${call.key}`)
        continue
      }
      const required = extractPlaceholders(template)
      if (!required.length) continue
      const provided = extractTopLevelObjectKeys(call.paramsArg)
      if (!provided) {
        missingParams.push(`${rel}:${call.line} -> sw.${call.key} 缺少参数对象 (需要: ${required.join(', ')})`)
        continue
      }
      const missing = required.filter(name => !provided.has(name))
      if (missing.length) {
        missingParams.push(`${rel}:${call.line} -> sw.${call.key} 缺少参数 [${missing.join(', ')}]`)
      }
    }
  }

  assert.ok(checkedCalls >= 100, `扫描到的 sw.* 调用数量异常偏低: ${checkedCalls}`)
  assert.deepEqual(missingKeys, [], `存在未定义的 sw.* 文案键:\n${missingKeys.join('\n')}`)
  assert.deepEqual(missingParams, [], `存在缺少占位符参数的 t('sw.*') 调用:\n${missingParams.join('\n')}`)
})

test('11 国语言包中的 sw.* 键占位符集合与 zh-CN 完全一致', () => {
  const langFiles = fs.readdirSync(localesDir).filter(name => name.endsWith('.json'))
  assert.ok(langFiles.length >= 11, `语言文件数量异常: ${langFiles.length}`)

  const zhSw = JSON.parse(fs.readFileSync(path.join(localesDir, 'zh-CN.json'), 'utf8')).sw
  const mismatches = []

  for (const file of langFiles) {
    const lang = file.slice(0, -5)
    const dict = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8')).sw || {}
    for (const [key, zhVal] of Object.entries(zhSw)) {
      const zhPhs = [...new Set(extractPlaceholders(zhVal))].sort()
      const targetVal = dict[key]
      if (typeof targetVal !== 'string') {
        mismatches.push(`${lang}: 缺失键 sw.${key}`)
        continue
      }
      const targetPhs = [...new Set(extractPlaceholders(targetVal))].sort()
      if (JSON.stringify(zhPhs) !== JSON.stringify(targetPhs)) {
        mismatches.push(`${lang}: sw.${key} 占位符不一致 (zh=${zhPhs.join(',')}, got=${targetPhs.join(',')})`)
      }
    }
  }

  assert.deepEqual(mismatches, [], `多语言占位符不一致:\n${mismatches.join('\n')}`)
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
