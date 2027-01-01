/**
 * 语言包聚合入口
 * 从 modules/ 导入所有模块，按语言合并输出
 */
import { SUPPORTED_LANGS } from './helper.js'
import common from './modules/common.js'
import sidebar from './modules/sidebar.js'
import instance from './modules/instance.js'
import dashboard from './modules/dashboard.js'
import services from './modules/services.js'
import settings from './modules/settings.js'
import models from './modules/models.js'
import agents from './modules/agents.js'
import agentDetail from './modules/agentDetail.js'
import gateway from './modules/gateway.js'
import security from './modules/security.js'
import communication from './modules/communication.js'
import channels from './modules/channels.js'
import memory from './modules/memory.js'
import dreaming from './modules/dreaming.js'
import cron from './modules/cron.js'
import usage from './modules/usage.js'
import skills from './modules/skills.js'
import chat from './modules/chat.js'
import chatDebug from './modules/chat-debug.js'
import setup from './modules/setup.js'
import about from './modules/about.js'
import ext from './modules/ext.js'
import logs from './modules/logs.js'
import assistant from './modules/assistant.js'
import toast from './modules/toast.js'
import modal from './modules/modal.js'
import engagement from './modules/engagement.js'
import diagnose from './modules/diagnose.js'
import routeMap from './modules/routeMap.js'
import extensions from './modules/extensions.js'
import engine from './modules/engine.js'
import ciaoBug from './modules/ciaoBug.js'
import cliConflict from './modules/cliConflict.js'
import glossary from './modules/glossary.js'
import hermesLazyDeps from './modules/hermesLazyDeps.js'
import notifications from './modules/notifications.js'
import kernel from './modules/kernel.js'
import siteMessages from './modules/siteMessages.js'
import media from './modules/media.js'
import modelChannels from './modules/model-channels.js'
import deepseekHarness from './modules/deepseek-harness.js'
import openCode from './modules/opencode.js'
import pi from './modules/pi.js'
import platform from './modules/platform.js'
import sw from './modules/switch.js'

const MODULES = {
  common, sidebar, instance, dashboard, services, settings,
  models, agents, agentDetail, gateway, security, communication, channels,
  memory, dreaming, cron, usage, skills, chat, chatDebug, setup, about,
  ext, logs, assistant, toast, modal, engagement, diagnose, routeMap, extensions,
  engine, ciaoBug, cliConflict, glossary, hermesLazyDeps, notifications, kernel, siteMessages, media,
  modelChannels, deepseekHarness, openCode, pi, platform, sw,
}

/** 判断是否是 _() 调用产生的翻译对象（有 'zh-CN' 字符串字段） */
function _isTranslationObject(v) {
  return v && typeof v === 'object' && typeof v['zh-CN'] === 'string'
}

/** 递归 materialize：把翻译对象转成当前语言的字符串，嵌套对象继续递归 */
function _materialize(entries, lang) {
  const out = {}
  for (const [key, val] of Object.entries(entries)) {
    if (_isTranslationObject(val)) {
      out[key] = val[lang] || val['zh-CN'] || key
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      // 嵌套字典（如 common.errorHint.{generic,network,...}）— 递归
      out[key] = _materialize(val, lang)
    } else {
      out[key] = val
    }
  }
  return out
}

/** 构建所有语言字典 { 'zh-CN': { common: {...}, sidebar: {...}, ... }, ... } */
export function buildLocales() {
  const result = {}
  for (const lang of SUPPORTED_LANGS) {
    result[lang] = {}
    for (const [mod, entries] of Object.entries(MODULES)) {
      result[lang][mod] = _materialize(entries, lang)
    }
  }
  return result
}
