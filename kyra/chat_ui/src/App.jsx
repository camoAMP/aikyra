import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { backupChatToFirebase, isFirebaseConfigured } from './firebase/client'
import myAiContext from './data/my-ai-context.json'
import './App.css'

const DEFAULT_KIRA_URL = (
  import.meta.env.VITE_KIRA_BASE_URL ?? '/kira-api'
).trim()

const DEFAULT_OLLAMA_URL = (
  import.meta.env.VITE_OLLAMA_BASE_URL ?? '/ollama-api'
).trim()

const DEFAULT_TERMUX_BRIDGE_URL = (
  import.meta.env.VITE_TERMUX_BRIDGE_URL ?? '/termux-bridge'
).trim()

const DEFAULT_TERMUX_API_URL = (
  import.meta.env.VITE_TERMUX_API_URL ?? '/termux-api'
).trim()

const DEFAULT_TERMUX_BRIDGE_COMMAND_PATH = (
  import.meta.env.VITE_TERMUX_BRIDGE_COMMAND_PATH ?? '/api/run'
).trim()

const DEFAULT_TERMUX_API_ACTION_PATH = (
  import.meta.env.VITE_TERMUX_API_ACTION_PATH ?? '/battery-status'
).trim()

const DEFAULT_OLLAMA_MODEL =
  myAiContext.ollama_models?.[0] ?? 'qwen2.5-coder:7b'
const DEFAULT_LOCAL_CONTROL_URL = (
  import.meta.env.VITE_LOCAL_CONTROL_BASE_URL ?? '/local-control'
).trim()
const DEFAULT_MODEL_TEST_PROMPT =
  'Reply with "MODEL_OK" and one short sentence describing your current capability.'

const DEFAULT_CHAT_TITLE = 'New chat'
const KIRA_DEFAULT_PORT = 8787
const OLLAMA_DEFAULT_PORT = 11434
const TERMUX_BRIDGE_DEFAULT_PORT = 8020
const TERMUX_API_DEFAULT_PORT = 8020
const SETTINGS_STORAGE_KEY = 'agent_kyra_settings_v1'
const TERMUX_STATUS_CANDIDATE_PATHS = ['/health', '/status', '/api/health', '/api/status']
const TERMUX_API_STATUS_CANDIDATE_PATHS = [
  '/health',
  '/status',
  '/api/health',
  '/api/status',
  '/battery-status',
]
const TERMUX_QUICK_ACTIONS = [
  {
    key: 'battery',
    label: 'Battery',
    method: 'GET',
    path: '/battery-status',
    payload: '',
  },
  {
    key: 'wifi',
    label: 'Wi-Fi',
    method: 'GET',
    path: '/wifi-connectioninfo',
    payload: '',
  },
  {
    key: 'clipboard',
    label: 'Clipboard',
    method: 'GET',
    path: '/clipboard-get',
    payload: '',
  },
]

const FALLBACK_PROMPTS = [
  'who are you',
  'what can you do',
  'how do you understand',
  'what is the smartest move next',
]

const readStoredSettings = () => {
  if (typeof globalThis.localStorage === 'undefined') {
    return {}
  }

  try {
    const raw = globalThis.localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw) {
      return {}
    }

    const decoded = JSON.parse(raw)
    return decoded && typeof decoded === 'object' ? decoded : {}
  } catch {
    return {}
  }
}

const writeStoredSettings = (settings) => {
  if (typeof globalThis.localStorage === 'undefined') {
    return
  }

  try {
    globalThis.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Ignore storage write failures.
  }
}

const readStoredString = (settings, key, fallback = '') => {
  const value = settings?.[key]
  return typeof value === 'string' ? value : fallback
}

const readStoredBoolean = (settings, key, fallback = false) => {
  const value = settings?.[key]
  return typeof value === 'boolean' ? value : fallback
}

const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms))

const makeId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now()}-${Math.random().toString(16).slice(2)}`

const createChat = () => ({
  id: makeId(),
  title: DEFAULT_CHAT_TITLE,
  messages: [],
})

const shortenTitle = (text) => {
  const trimmed = text.trim()
  if (trimmed.length <= 34) {
    return trimmed
  }

  return `${trimmed.slice(0, 34)}...`
}

const summarizeMessage = (text) => {
  const clean = text.trim()
  if (!clean) {
    return 'No messages yet'
  }

  if (clean.length <= 42) {
    return clean
  }

  return `${clean.slice(0, 42)}...`
}

const normalizeBaseUrl = (value, fallback = '/kira-api') => {
  const trimmed = value.trim()
  if (!trimmed) {
    return fallback
  }

  if (trimmed.startsWith('/')) {
    const normalizedPath = trimmed.replace(/\/+$/, '')
    return normalizedPath || '/'
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`

  return withScheme.replace(/\/+$/, '')
}

const isNativePlatform = () => Capacitor.isNativePlatform()
const isNativeAndroid = () => isNativePlatform() && Capacitor.getPlatform() === 'android'

const isPathBaseUrl = (value) => value.startsWith('/')

const isLikelyNetworkFailure = (rawError) => {
  const message = (rawError ?? '').toString().trim().toLowerCase()

  return (
    message.includes('failed to fetch') ||
    message.includes('networkerror') ||
    message.includes('fetch failed') ||
    message.includes('connection refused') ||
    message.includes('econnrefused') ||
    message.includes('status 502') ||
    message.includes('status 503')
  )
}

const buildDirectBaseCandidates = (port) => {
  if (globalThis.location?.protocol === 'https:') {
    return []
  }

  const host = (globalThis.location?.hostname ?? '').trim()
  const candidates = []

  if (host) {
    candidates.push(`http://${host}:${port}`)
  }

  if (host !== 'localhost') {
    candidates.push(`http://localhost:${port}`)
  }

  if (host !== '127.0.0.1') {
    candidates.push(`http://127.0.0.1:${port}`)
  }

  if (isNativeAndroid()) {
    candidates.push(`http://10.0.2.2:${port}`)
    candidates.push(`http://10.0.3.2:${port}`)
  }

  return Array.from(
    new Set(candidates.map((entry) => normalizeBaseUrl(entry, `http://127.0.0.1:${port}`))),
  )
}

const safeNumber = (value) => (Number.isFinite(value) ? Number(value) : null)

const parseIntegerInput = (value, fallback, min, max) => {
  const parsed = Number.parseInt(`${value}`, 10)
  const resolved = Number.isFinite(parsed) ? parsed : fallback
  const boundedLower = Math.max(resolved, min)
  return Math.min(boundedLower, max)
}

const parseFloatInput = (value, fallback, min, max) => {
  const parsed = Number.parseFloat(`${value}`)
  const resolved = Number.isFinite(parsed) ? parsed : fallback
  const boundedLower = Math.max(resolved, min)
  return Math.min(boundedLower, max)
}

const normalizeModelList = (value) =>
  Array.isArray(value)
    ? value
        .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
        .filter(Boolean)
    : []

const sortUnique = (entries) =>
  Array.from(new Set(entries)).sort((a, b) => a.localeCompare(b))

const normalizePathSegment = (value, fallback) => {
  const trimmed = value.trim()
  if (!trimmed) {
    return fallback
  }

  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

const toPrettyOutput = (value) => {
  if (typeof value === 'string') {
    return value
  }

  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const toHeaderObject = (headersInit) => {
  if (!headersInit) {
    return {}
  }

  if (headersInit instanceof Headers) {
    return Object.fromEntries(headersInit.entries())
  }

  if (Array.isArray(headersInit)) {
    return Object.fromEntries(headersInit)
  }

  return { ...headersInit }
}

const tryParseJson = (value) => {
  if (typeof value !== 'string') {
    return null
  }

  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const parseNativeError = (status, data) => {
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error.trim()
    }

    return `HTTP ${status}`
  }

  if (typeof data === 'string') {
    const parsed = tryParseJson(data)
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim()
    }

    const trimmed = data.trim()
    return trimmed || `HTTP ${status}`
  }

  return `HTTP ${status}`
}

const parseNativeJson = (status, data) => {
  if (data === null || data === undefined) {
    throw new Error(`Invalid JSON response (HTTP ${status})`)
  }

  if (typeof data === 'string') {
    const parsed = tryParseJson(data)
    if (parsed !== null) {
      return parsed
    }

    throw new Error(`Invalid JSON response (HTTP ${status})`)
  }

  return data
}

const parseError = async (response) => {
  const raw = await response.text()
  try {
    const decoded = JSON.parse(raw)
    if (decoded && typeof decoded.error === 'string' && decoded.error.trim()) {
      return decoded.error.trim()
    }
    return raw || `HTTP ${response.status}`
  } catch {
    return raw || `HTTP ${response.status}`
  }
}

const fetchJson = async (url, options = {}) => {
  const isAbsoluteHttpUrl = /^https?:\/\//i.test(url)

  if (isNativePlatform() && isAbsoluteHttpUrl) {
    const method = (options.method ?? 'GET').toString().toUpperCase()
    const headers = toHeaderObject(options.headers)
    const contentType = (headers['content-type'] ?? headers['Content-Type'] ?? '')
      .toString()
      .toLowerCase()

    let data
    if (options.body !== null && options.body !== undefined) {
      if (typeof options.body === 'string' && contentType.includes('application/json')) {
        data = tryParseJson(options.body) ?? options.body
      } else {
        data = options.body
      }
    }

    const response = await CapacitorHttp.request({
      url,
      method,
      headers,
      data,
    })

    if (response.status < 200 || response.status >= 300) {
      throw new Error(parseNativeError(response.status, response.data))
    }

    return parseNativeJson(response.status, response.data)
  }

  const response = await fetch(url, options)
  if (!response.ok) {
    const errorText = await parseError(response)
    throw new Error(errorText)
  }

  return response.json()
}

const fetchAny = async (url, options = {}) => {
  const isAbsoluteHttpUrl = /^https?:\/\//i.test(url)

  if (isNativePlatform() && isAbsoluteHttpUrl) {
    const method = (options.method ?? 'GET').toString().toUpperCase()
    const headers = toHeaderObject(options.headers)
    const contentType = (headers['content-type'] ?? headers['Content-Type'] ?? '')
      .toString()
      .toLowerCase()

    let data
    if (options.body !== null && options.body !== undefined) {
      if (typeof options.body === 'string' && contentType.includes('application/json')) {
        data = tryParseJson(options.body) ?? options.body
      } else {
        data = options.body
      }
    }

    const response = await CapacitorHttp.request({
      url,
      method,
      headers,
      data,
    })

    if (response.status < 200 || response.status >= 300) {
      throw new Error(parseNativeError(response.status, response.data))
    }

    return response.data
  }

  const response = await fetch(url, options)
  const raw = await response.text()
  const parsed = tryParseJson(raw)

  if (!response.ok) {
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      throw new Error(parsed.error.trim())
    }

    const cleanError = raw.trim()
    throw new Error(cleanError || `HTTP ${response.status}`)
  }

  return parsed ?? raw
}

const loadTermuxStatus = async ({ baseUrl, fallbackBase, candidatePaths }) => {
  const cleanBase = normalizeBaseUrl(baseUrl, fallbackBase)
  let lastError = null

  for (const path of candidatePaths) {
    try {
      const payload = await fetchAny(`${cleanBase}${path}`)
      return {
        path,
        payload,
      }
    } catch (error) {
      lastError = error
    }
  }

  if (lastError) {
    throw lastError
  }

  throw new Error('No status endpoint responded.')
}

const loadTermuxBridgeStatus = async (baseUrl) =>
  loadTermuxStatus({
    baseUrl,
    fallbackBase: '/termux-bridge',
    candidatePaths: TERMUX_STATUS_CANDIDATE_PATHS,
  })

const loadTermuxApiStatus = async (baseUrl) =>
  loadTermuxStatus({
    baseUrl,
    fallbackBase: '/termux-api',
    candidatePaths: TERMUX_API_STATUS_CANDIDATE_PATHS,
  })

const runTermuxBridgeCommand = async ({ baseUrl, commandPath, command }) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/termux-bridge')
  const resolvedPath = normalizePathSegment(commandPath, '/api/run')
  const cleanCommand = command.trim()

  if (!cleanCommand) {
    throw new Error('Command is required.')
  }

  const bodyCandidates = [
    { command: cleanCommand },
    { cmd: cleanCommand },
    { input: cleanCommand },
  ]

  let lastError = null
  for (const body of bodyCandidates) {
    try {
      const payload = await fetchAny(`${cleanBase}${resolvedPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })

      return {
        path: resolvedPath,
        payload,
      }
    } catch (error) {
      lastError = error
    }
  }

  try {
    const payload = await fetchAny(
      `${cleanBase}${resolvedPath}?command=${encodeURIComponent(cleanCommand)}`,
      { method: 'GET' },
    )
    return {
      path: `${resolvedPath}?command=...`,
      payload,
    }
  } catch (error) {
    lastError = error
  }

  if (lastError) {
    throw lastError
  }

  throw new Error('Unable to run bridge command.')
}

const runTermuxApiAction = async ({
  baseUrl,
  actionPath,
  method,
  payload,
}) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/termux-api')
  const resolvedPath = normalizePathSegment(actionPath, '/battery-status')
  const resolvedMethod = (method ?? 'GET').toString().toUpperCase()

  const options = {
    method: resolvedMethod,
  }

  if (resolvedMethod !== 'GET' && payload !== undefined) {
    options.headers = {
      'content-type': 'application/json',
    }
    options.body = JSON.stringify(payload)
  }

  const responsePayload = await fetchAny(`${cleanBase}${resolvedPath}`, options)
  return {
    path: resolvedPath,
    payload: responsePayload,
  }
}

const parseOptionalPayload = (rawPayload) => {
  const trimmed = rawPayload.trim()
  if (!trimmed) {
    return undefined
  }

  const parsed = tryParseJson(trimmed)
  if (parsed === null) {
    throw new Error('Payload must be valid JSON.')
  }

  return parsed
}

const loadKiraStatus = async (baseUrl) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/kira-api')
  const [status, kbEnvelope] = await Promise.all([
    fetchJson(`${cleanBase}/api/status`),
    fetchJson(`${cleanBase}/api/kb`),
  ])

  return {
    status,
    kb: kbEnvelope?.kb ?? null,
  }
}

const loadOllamaStatus = async (baseUrl) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/ollama-api')
  const tags = await fetchJson(`${cleanBase}/api/tags`)
  const models = Array.isArray(tags?.models)
    ? tags.models
        .map((entry) => (typeof entry?.name === 'string' ? entry.name.trim() : ''))
        .filter(Boolean)
    : []

  return {
    models,
  }
}

const loadLocalModelStatus = async (baseUrl = DEFAULT_LOCAL_CONTROL_URL) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/local-control')
  return fetchJson(`${cleanBase}/models`, {
    cache: 'no-store',
  })
}

const runLocalRuntimeAction = async ({
  action,
  payload = {},
  baseUrl = DEFAULT_LOCAL_CONTROL_URL,
}) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/local-control')
  return fetchJson(`${cleanBase}/runtime/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

const sendKiraPrompt = async ({
  baseUrl,
  prompt,
  model,
  feedChat,
  system,
}) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/kira-api')
  const payload = {
    prompt,
    feed_chat: feedChat,
  }

  if (model) {
    payload.model = model
  }

  if (system) {
    payload.system = system
  }

  return fetchJson(`${cleanBase}/api/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

const sendOllamaPrompt = async ({ baseUrl, prompt, model, system }) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/ollama-api')
  const resolvedModel = model?.trim()

  if (!resolvedModel) {
    throw new Error('Ollama backup model is required')
  }

  const payload = {
    model: resolvedModel,
    prompt,
    stream: false,
  }

  if (system) {
    payload.system = system
  }

  return fetchJson(`${cleanBase}/api/generate`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

const sendTrainingFeed = async ({ baseUrl, payload }) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/kira-api')
  return fetchJson(`${cleanBase}/api/feed`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

const runTrainingAppend = async ({ baseUrl, payload }) => {
  const cleanBase = normalizeBaseUrl(baseUrl, '/kira-api')
  return fetchJson(`${cleanBase}/api/append`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

const buildStarterPrompts = (kb) => {
  if (!kb || typeof kb !== 'object') {
    return FALLBACK_PROMPTS
  }

  const intentTriggers = kb.intent_triggers ?? {}
  const contextTriggers = kb.context_triggers ?? []

  const candidates = [
    intentTriggers.identity?.[0],
    intentTriggers.capabilities?.[0],
    intentTriggers.understanding?.[0],
    contextTriggers[0],
    intentTriggers.next_step?.[0],
    intentTriggers.help?.[0],
  ]

  const cleaned = candidates
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean)

  const unique = Array.from(new Set(cleaned))

  if (unique.length >= 4) {
    return unique.slice(0, 4)
  }

  const merged = [...unique]
  for (const fallback of FALLBACK_PROMPTS) {
    if (!merged.includes(fallback)) {
      merged.push(fallback)
    }
    if (merged.length >= 4) {
      break
    }
  }

  return merged
}

const buildLocalFallbackReply = (input) => {
  const normalized = input.toLowerCase()

  if (normalized.includes('security')) {
    return 'Start with threat modeling, strict input validation, and least-privilege defaults, then add dependency + secret scanning in CI.'
  }

  if (normalized.includes('performance')) {
    return 'Capture baseline metrics, identify the top latency path, and remove repeated work with caching and precomputation where safe.'
  }

  if (normalized.includes('test')) {
    return 'Cover your primary user flow with one integration test first, then add focused unit tests around edge cases and failure paths.'
  }

  return 'I can break this down into concrete implementation steps with priorities, risks, and validation checks.'
}

const formatMessageMeta = (meta) => {
  if (!meta) {
    return ''
  }

  const parts = []
  if (meta.provider) {
    parts.push(meta.provider)
  }
  if (meta.model) {
    parts.push(meta.model)
  }
  if (meta.route) {
    parts.push(meta.route)
  }
  if (meta.decisionMode) {
    parts.push(`mode:${meta.decisionMode}`)
  }
  if (meta.decisionConfidence !== null && meta.decisionConfidence !== undefined) {
    parts.push(`conf:${Number(meta.decisionConfidence).toFixed(3)}`)
  }
  if (meta.latencyMs !== null && meta.latencyMs !== undefined) {
    parts.push(`${meta.latencyMs}ms`)
  }

  return parts.join(' | ')
}

const humanizeConnectionError = (rawError, serviceName) => {
  const message = (rawError ?? '').toString().trim()
  const lower = message.toLowerCase()

  if (!message) {
    return `${serviceName} is not reachable right now.`
  }

  if (isLikelyNetworkFailure(lower)) {
    const startHint =
      serviceName === 'Kira'
        ? ' Run "npm run kira:start" in kyra/chat_ui for the full local stack.'
        : ''
    const androidHint =
      serviceName === 'Kira' && isNativeAndroid()
        ? ' On Android device, set Kira URL to http://<your-computer-lan-ip>:8787.'
        : ''
    return `${serviceName} is offline or still starting.${startHint}${androidHint}`
  }

  if (lower.includes('timeout')) {
    return `${serviceName} is taking too long to respond.`
  }

  return `${serviceName} is temporarily unavailable.`
}

const humanizeLocalControlError = (rawError) => {
  const message = (rawError ?? '').toString().trim()
  const lower = message.toLowerCase()

  if (!message) {
    return 'Local runtime control endpoint is unavailable.'
  }

  if (lower.includes('404') || lower.includes('not found')) {
    return 'Local runtime controls are unavailable in this mode. Run `npm run dev` in `kyra/chat_ui`.'
  }

  if (lower.includes('403') || lower.includes('forbidden')) {
    return 'Local runtime controls are blocked for this host for safety.'
  }

  return message
}

function App() {
  const initialChat = useMemo(() => createChat(), [])
  const storedSettings = useMemo(() => readStoredSettings(), [])
  const [chats, setChats] = useState([initialChat])
  const [activeChatId, setActiveChatId] = useState(initialChat.id)
  const [inputValue, setInputValue] = useState('')
  const [isResponding, setIsResponding] = useState(false)
  const [isSidebarOpen, setIsSidebarOpen] = useState(
    () => (globalThis.innerWidth ?? 1024) >= 900,
  )

  const initialKiraBaseUrl = normalizeBaseUrl(
    readStoredString(storedSettings, 'kiraBaseUrl', DEFAULT_KIRA_URL),
    '/kira-api',
  )
  const initialOllamaBaseUrl = normalizeBaseUrl(
    readStoredString(storedSettings, 'ollamaBaseUrl', DEFAULT_OLLAMA_URL),
    '/ollama-api',
  )
  const initialTermuxBridgeUrl = normalizeBaseUrl(
    readStoredString(storedSettings, 'termuxBridgeUrl', DEFAULT_TERMUX_BRIDGE_URL),
    '/termux-bridge',
  )
  const initialTermuxApiUrl = normalizeBaseUrl(
    readStoredString(storedSettings, 'termuxApiUrl', DEFAULT_TERMUX_API_URL),
    '/termux-api',
  )
  const initialDarkMode = readStoredBoolean(storedSettings, 'darkMode', false)

  const [useKiraBackend, setUseKiraBackend] = useState(
    () => readStoredBoolean(storedSettings, 'useKiraBackend', true),
  )
  const [feedChat, setFeedChat] = useState(
    () => readStoredBoolean(storedSettings, 'feedChat', true),
  )
  const [modelOverride, setModelOverride] = useState('')
  const [darkMode, setDarkMode] = useState(initialDarkMode)

  const [autoFailover, setAutoFailover] = useState(
    () => readStoredBoolean(storedSettings, 'autoFailover', true),
  )
  const [backupProvider, setBackupProvider] = useState(() => {
    const storedValue = readStoredString(storedSettings, 'backupProvider', 'ollama')
    if (storedValue === 'none' || storedValue === 'local' || storedValue === 'ollama') {
      return storedValue
    }
    return 'ollama'
  })

  const [kiraBaseUrl, setKiraBaseUrl] = useState(initialKiraBaseUrl)
  const [kiraBaseUrlInput, setKiraBaseUrlInput] = useState(initialKiraBaseUrl)
  const [kiraStatus, setKiraStatus] = useState(null)
  const [kiraKb, setKiraKb] = useState(myAiContext.knowledge_base ?? null)
  const [kiraError, setKiraError] = useState('')
  const [isCheckingKira, setIsCheckingKira] = useState(false)

  const [ollamaBaseUrl, setOllamaBaseUrl] = useState(initialOllamaBaseUrl)
  const [ollamaBaseUrlInput, setOllamaBaseUrlInput] = useState(initialOllamaBaseUrl)
  const [ollamaModel, setOllamaModel] = useState(
    () => readStoredString(storedSettings, 'ollamaModel', DEFAULT_OLLAMA_MODEL),
  )
  const [ollamaModels, setOllamaModels] = useState(myAiContext.ollama_models ?? [])
  const [ollamaError, setOllamaError] = useState('')
  const [ollamaOnline, setOllamaOnline] = useState(null)
  const [isCheckingOllama, setIsCheckingOllama] = useState(false)
  const [localModelSearch, setLocalModelSearch] = useState('')
  const [localModelPullInput, setLocalModelPullInput] = useState('')
  const [localModelTestPrompt, setLocalModelTestPrompt] = useState(DEFAULT_MODEL_TEST_PROMPT)
  const [localModelInventory, setLocalModelInventory] = useState([])
  const [localControlError, setLocalControlError] = useState('')
  const [localControlLog, setLocalControlLog] = useState('Local model controls ready.')
  const [localControlAvailable, setLocalControlAvailable] = useState(null)
  const [localOllamaRunning, setLocalOllamaRunning] = useState(null)
  const [isCheckingLocalModels, setIsCheckingLocalModels] = useState(false)
  const [isRunningLocalRuntimeAction, setIsRunningLocalRuntimeAction] = useState(false)
  const [isPullingLocalModel, setIsPullingLocalModel] = useState(false)
  const [isTestingBackupModel, setIsTestingBackupModel] = useState(false)

  const [termuxBridgeUrl, setTermuxBridgeUrl] = useState(initialTermuxBridgeUrl)
  const [termuxBridgeUrlInput, setTermuxBridgeUrlInput] = useState(initialTermuxBridgeUrl)
  const [termuxBridgeCommandPath, setTermuxBridgeCommandPath] = useState(() =>
    normalizePathSegment(
      readStoredString(
        storedSettings,
        'termuxBridgeCommandPath',
        DEFAULT_TERMUX_BRIDGE_COMMAND_PATH,
      ),
      '/api/run',
    ),
  )
  const [termuxCommand, setTermuxCommand] = useState(() =>
    readStoredString(storedSettings, 'termuxCommand', 'termux-battery-status'),
  )
  const [termuxBridgeOnline, setTermuxBridgeOnline] = useState(null)
  const [termuxBridgeError, setTermuxBridgeError] = useState('')
  const [isCheckingTermuxBridge, setIsCheckingTermuxBridge] = useState(false)
  const [isRunningTermuxCommand, setIsRunningTermuxCommand] = useState(false)

  const [termuxApiUrl, setTermuxApiUrl] = useState(initialTermuxApiUrl)
  const [termuxApiUrlInput, setTermuxApiUrlInput] = useState(initialTermuxApiUrl)
  const [termuxApiMethod, setTermuxApiMethod] = useState(() => {
    const method = readStoredString(storedSettings, 'termuxApiMethod', 'GET').toUpperCase()
    return method === 'POST' ? 'POST' : 'GET'
  })
  const [termuxApiActionPath, setTermuxApiActionPath] = useState(() =>
    normalizePathSegment(
      readStoredString(
        storedSettings,
        'termuxApiActionPath',
        DEFAULT_TERMUX_API_ACTION_PATH,
      ),
      '/battery-status',
    ),
  )
  const [termuxPayloadInput, setTermuxPayloadInput] = useState(() =>
    readStoredString(storedSettings, 'termuxPayloadInput', ''),
  )
  const [termuxApiOnline, setTermuxApiOnline] = useState(null)
  const [termuxApiError, setTermuxApiError] = useState('')
  const [isCheckingTermuxApi, setIsCheckingTermuxApi] = useState(false)
  const [isRunningTermuxApiAction, setIsRunningTermuxApiAction] = useState(false)
  const [termuxLog, setTermuxLog] = useState('Termux integrations are ready.')

  const [firebaseSyncError, setFirebaseSyncError] = useState('')
  const [firebaseLastSyncAt, setFirebaseLastSyncAt] = useState('')
  const [trainNote, setTrainNote] = useState('')
  const [trainEventType, setTrainEventType] = useState('fact')
  const [trainChannel, setTrainChannel] = useState('')
  const [trainSource, setTrainSource] = useState(() =>
    readStoredString(storedSettings, 'trainSource', 'agent_kyra_train_ui'),
  )
  const [trainVelocity, setTrainVelocity] = useState('0.74')
  const [trainTtlSeconds, setTrainTtlSeconds] = useState('7200')
  const [trainAutoAppend, setTrainAutoAppend] = useState(true)
  const [trainMaxEvents, setTrainMaxEvents] = useState('1200')
  const [trainMaxQuality, setTrainMaxQuality] = useState('400')
  const [trainScanMode, setTrainScanMode] = useState('latest')
  const [isTrainingFeedRunning, setIsTrainingFeedRunning] = useState(false)
  const [isTrainingAppendRunning, setIsTrainingAppendRunning] = useState(false)
  const [trainingLog, setTrainingLog] = useState('Training controls ready.')

  const checkSeqRef = useRef(0)
  const ollamaCheckSeqRef = useRef(0)
  const termuxBridgeCheckSeqRef = useRef(0)
  const termuxApiCheckSeqRef = useRef(0)
  const threadEndRef = useRef(null)
  const composerTextareaRef = useRef(null)

  const activeChat = chats.find((chat) => chat.id === activeChatId) ?? chats[0]
  const latestAssistantMessage =
    activeChat?.messages
      ?.slice()
      .reverse()
      .find((message) => message.role === 'assistant' && message.content.trim()) ?? null

  const effectiveKb = kiraKb ?? myAiContext.knowledge_base ?? null
  const starterPrompts = useMemo(
    () => buildStarterPrompts(effectiveKb),
    [effectiveKb],
  )

  const primaryModelOptions = useMemo(() => {
    const options = new Set(myAiContext.ollama_models ?? [])
    const currentModel = kiraStatus?.chat?.model

    if (typeof currentModel === 'string' && currentModel.trim()) {
      options.add(currentModel.trim())
    }

    return Array.from(options).sort((a, b) => a.localeCompare(b))
  }, [kiraStatus])

  const backupModelOptions = useMemo(() => {
    const options = new Set([
      ...(myAiContext.ollama_models ?? []),
      ...ollamaModels,
      ...localModelInventory,
    ])
    if (ollamaModel.trim()) {
      options.add(ollamaModel.trim())
    }

    return Array.from(options).sort((a, b) => a.localeCompare(b))
  }, [ollamaModels, ollamaModel, localModelInventory])

  const filteredBackupModelOptions = useMemo(() => {
    const query = localModelSearch.trim().toLowerCase()
    const base = query
      ? backupModelOptions.filter((entry) => entry.toLowerCase().includes(query))
      : backupModelOptions

    if (ollamaModel.trim() && !base.includes(ollamaModel.trim())) {
      return [ollamaModel.trim(), ...base]
    }

    return base
  }, [backupModelOptions, localModelSearch, ollamaModel])

  const checkKiraNow = useCallback(async (targetBaseUrl) => {
    const seq = ++checkSeqRef.current
    const cleanBase = normalizeBaseUrl(targetBaseUrl, '/kira-api')

    setIsCheckingKira(true)
    setKiraError('')

    try {
      const { status, kb } = await loadKiraStatus(cleanBase)

      if (seq !== checkSeqRef.current) {
        return
      }

      setKiraStatus(status)
      if (kb) {
        setKiraKb(kb)
      }
    } catch (error) {
      if (seq !== checkSeqRef.current) {
        return
      }

      const rawMessage =
        error instanceof Error ? error.message : 'Unable to reach Kira API'

      if (isPathBaseUrl(cleanBase) && isLikelyNetworkFailure(rawMessage)) {
        for (const candidateBase of buildDirectBaseCandidates(KIRA_DEFAULT_PORT)) {
          if (candidateBase === cleanBase) {
            continue
          }

          try {
            const { status, kb } = await loadKiraStatus(candidateBase)

            if (seq !== checkSeqRef.current) {
              return
            }

            setKiraBaseUrl(candidateBase)
            setKiraBaseUrlInput(candidateBase)
            setKiraStatus(status)
            if (kb) {
              setKiraKb(kb)
            }
            setKiraError('')
            return
          } catch {
            continue
          }
        }
      }

      setKiraStatus(null)
      setKiraError(humanizeConnectionError(rawMessage, 'Kira'))
    } finally {
      if (seq === checkSeqRef.current) {
        setIsCheckingKira(false)
      }
    }
  }, [])

  const checkOllamaNow = useCallback(async (targetBaseUrl) => {
    const seq = ++ollamaCheckSeqRef.current
    const cleanBase = normalizeBaseUrl(targetBaseUrl, '/ollama-api')

    setIsCheckingOllama(true)
    setOllamaError('')

    try {
      const status = await loadOllamaStatus(cleanBase)

      if (seq !== ollamaCheckSeqRef.current) {
        return
      }

      setOllamaOnline(true)
      if (status.models.length > 0) {
        setOllamaModels(status.models)
        if (!ollamaModel.trim()) {
          setOllamaModel(status.models[0])
        }
      }
    } catch (error) {
      if (seq !== ollamaCheckSeqRef.current) {
        return
      }

      const rawMessage =
        error instanceof Error ? error.message : 'Unable to reach Ollama API'

      if (isPathBaseUrl(cleanBase) && isLikelyNetworkFailure(rawMessage)) {
        for (const candidateBase of buildDirectBaseCandidates(OLLAMA_DEFAULT_PORT)) {
          if (candidateBase === cleanBase) {
            continue
          }

          try {
            const status = await loadOllamaStatus(candidateBase)

            if (seq !== ollamaCheckSeqRef.current) {
              return
            }

            setOllamaBaseUrl(candidateBase)
            setOllamaBaseUrlInput(candidateBase)
            setOllamaOnline(true)
            if (status.models.length > 0) {
              setOllamaModels(status.models)
              if (!ollamaModel.trim()) {
                setOllamaModel(status.models[0])
              }
            }
            setOllamaError('')
            return
          } catch {
            continue
          }
        }
      }

      setOllamaOnline(false)
      setOllamaError(humanizeConnectionError(rawMessage, 'Ollama'))
    } finally {
      if (seq === ollamaCheckSeqRef.current) {
        setIsCheckingOllama(false)
      }
    }
  }, [ollamaModel])

  const checkLocalModelsNow = useCallback(async () => {
    setIsCheckingLocalModels(true)
    setLocalControlError('')

    try {
      const payload = await loadLocalModelStatus(DEFAULT_LOCAL_CONTROL_URL)
      const models = sortUnique(normalizeModelList(payload?.models))
      const apiModels = normalizeModelList(payload?.api_models)
      const cliModels = normalizeModelList(payload?.cli_models)
      const manifestModels = normalizeModelList(payload?.manifest_models)
      const ollamaRunning = Boolean(payload?.ollama_running)

      setLocalControlAvailable(true)
      setLocalOllamaRunning(ollamaRunning)
      setLocalModelInventory(models)
      setOllamaModels((current) => sortUnique([...current, ...models]))
      if (models.length > 0) {
        setOllamaModel((current) => (current.trim() ? current : models[0]))
      }

      const details = [
        `models:${models.length}`,
        `api:${apiModels.length}`,
        `cli:${cliModels.length}`,
        `manifest:${manifestModels.length}`,
        `ollama:${ollamaRunning ? 'running' : 'offline'}`,
      ]
      setLocalControlLog(`local_model_scan ${details.join(' | ')}`)
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to check local model status'
      const friendlyMessage = humanizeLocalControlError(rawMessage)
      setLocalControlAvailable(false)
      setLocalControlError(friendlyMessage)
      setLocalControlLog(`local_control_error: ${friendlyMessage}`)
    } finally {
      setIsCheckingLocalModels(false)
    }
  }, [])

  const runLocalRuntimeActionNow = useCallback(
    async (action) => {
      if (isRunningLocalRuntimeAction) {
        setLocalControlLog('Local runtime command already running.')
        return
      }

      const actionLabel =
        action === 'start-kira'
          ? 'Starting Kira backend...'
          : action === 'stop-kira'
            ? 'Stopping Kira backend...'
            : 'Starting Ollama daemon...'

      setIsRunningLocalRuntimeAction(true)
      setLocalControlError('')
      setLocalControlLog(actionLabel)

      try {
        const result = await runLocalRuntimeAction({
          action,
          baseUrl: DEFAULT_LOCAL_CONTROL_URL,
        })

        const output = [result?.message, result?.stdout, result?.stderr]
          .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
          .filter(Boolean)
          .join('\n\n')

        setLocalControlAvailable(true)
        setLocalControlLog(output || `${action} completed.`)

        if (action === 'start-kira' || action === 'stop-kira') {
          if (useKiraBackend) {
            void checkKiraNow(kiraBaseUrl)
          }
        } else if (action === 'start-ollama') {
          void checkOllamaNow(ollamaBaseUrl)
        }

        void checkLocalModelsNow()
      } catch (error) {
        const rawMessage =
          error instanceof Error ? error.message : 'Unable to run local runtime command'
        const friendlyMessage = humanizeLocalControlError(rawMessage)
        setLocalControlAvailable(false)
        setLocalControlError(friendlyMessage)
        setLocalControlLog(`local_control_error: ${friendlyMessage}`)
      } finally {
        setIsRunningLocalRuntimeAction(false)
      }
    },
    [
      checkKiraNow,
      checkLocalModelsNow,
      checkOllamaNow,
      isRunningLocalRuntimeAction,
      kiraBaseUrl,
      ollamaBaseUrl,
      useKiraBackend,
    ],
  )

  const pullLocalModelNow = useCallback(async () => {
    if (isPullingLocalModel || isRunningLocalRuntimeAction || isTestingBackupModel) {
      setLocalControlLog('Another local model action is still running.')
      return
    }

    const model = localModelPullInput.trim() || ollamaModel.trim()
    if (!model) {
      setLocalControlLog('Model name is required. Example: qwen2.5-coder:7b')
      return
    }

    setIsPullingLocalModel(true)
    setLocalControlError('')
    setLocalControlLog(
      `Downloading model ${model}. This can take several minutes depending on size and network.`,
    )

    try {
      const result = await runLocalRuntimeAction({
        action: 'pull-model',
        payload: { model },
        baseUrl: DEFAULT_LOCAL_CONTROL_URL,
      })

      const output = [result?.message, result?.stdout, result?.stderr]
        .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
        .filter(Boolean)
        .join('\n\n')

      setLocalControlAvailable(true)
      setLocalControlLog(output || `Model ${model} is ready.`)
      setLocalModelPullInput(model)
      setOllamaModel(model)
      void checkLocalModelsNow()
      void checkOllamaNow(ollamaBaseUrl)
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to download model'
      const friendlyMessage = humanizeLocalControlError(rawMessage)
      setLocalControlAvailable(false)
      setLocalControlError(friendlyMessage)
      setLocalControlLog(`model_pull_error: ${friendlyMessage}`)
    } finally {
      setIsPullingLocalModel(false)
    }
  }, [
    checkLocalModelsNow,
    checkOllamaNow,
    isPullingLocalModel,
    isRunningLocalRuntimeAction,
    isTestingBackupModel,
    localModelPullInput,
    ollamaBaseUrl,
    ollamaModel,
  ])

  const testBackupModelNow = useCallback(async () => {
    if (isTestingBackupModel || isPullingLocalModel || isRunningLocalRuntimeAction) {
      setLocalControlLog('Another local model action is still running.')
      return
    }

    const model = ollamaModel.trim()
    if (!model) {
      setLocalControlLog('Select a backup model first.')
      return
    }

    const prompt = localModelTestPrompt.trim() || DEFAULT_MODEL_TEST_PROMPT
    setIsTestingBackupModel(true)
    setLocalControlError('')
    setLocalControlLog(`Testing model ${model}...`)

    try {
      const response = await sendOllamaPrompt({
        baseUrl: ollamaBaseUrl,
        prompt,
        model,
      })

      const responseText = (response?.response ?? '').toString().trim()
      setOllamaOnline(true)
      setOllamaError('')
      setLocalControlAvailable(true)
      setLocalControlLog(
        `model_test (${model}):\n${responseText || '[empty response]'}`,
      )
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : 'Model test failed'
      setOllamaOnline(false)
      setOllamaError(humanizeConnectionError(rawMessage, 'Ollama'))
      setLocalControlLog(`model_test_error: ${rawMessage}`)
    } finally {
      setIsTestingBackupModel(false)
    }
  }, [
    isPullingLocalModel,
    isRunningLocalRuntimeAction,
    isTestingBackupModel,
    localModelTestPrompt,
    ollamaBaseUrl,
    ollamaModel,
  ])

  const checkTermuxBridgeNow = useCallback(async (targetBaseUrl) => {
    const seq = ++termuxBridgeCheckSeqRef.current
    const cleanBase = normalizeBaseUrl(targetBaseUrl, '/termux-bridge')

    setIsCheckingTermuxBridge(true)
    setTermuxBridgeError('')

    try {
      const status = await loadTermuxBridgeStatus(cleanBase)

      if (seq !== termuxBridgeCheckSeqRef.current) {
        return
      }

      setTermuxBridgeOnline(true)
      setTermuxLog(`bridge_status (${status.path}):\n${toPrettyOutput(status.payload)}`)
    } catch (error) {
      if (seq !== termuxBridgeCheckSeqRef.current) {
        return
      }

      const rawMessage =
        error instanceof Error ? error.message : 'Unable to reach Termux bridge'

      if (isPathBaseUrl(cleanBase) && isLikelyNetworkFailure(rawMessage)) {
        for (const candidateBase of buildDirectBaseCandidates(TERMUX_BRIDGE_DEFAULT_PORT)) {
          if (candidateBase === cleanBase) {
            continue
          }

          try {
            const status = await loadTermuxBridgeStatus(candidateBase)

            if (seq !== termuxBridgeCheckSeqRef.current) {
              return
            }

            setTermuxBridgeUrl(candidateBase)
            setTermuxBridgeUrlInput(candidateBase)
            setTermuxBridgeOnline(true)
            setTermuxBridgeError('')
            setTermuxLog(
              `bridge_status (${status.path}):\n${toPrettyOutput(status.payload)}`,
            )
            return
          } catch {
            continue
          }
        }
      }

      setTermuxBridgeOnline(false)
      setTermuxBridgeError(humanizeConnectionError(rawMessage, 'Termux bridge'))
    } finally {
      if (seq === termuxBridgeCheckSeqRef.current) {
        setIsCheckingTermuxBridge(false)
      }
    }
  }, [])

  const checkTermuxApiNow = useCallback(async (targetBaseUrl) => {
    const seq = ++termuxApiCheckSeqRef.current
    const cleanBase = normalizeBaseUrl(targetBaseUrl, '/termux-api')

    setIsCheckingTermuxApi(true)
    setTermuxApiError('')

    try {
      const status = await loadTermuxApiStatus(cleanBase)

      if (seq !== termuxApiCheckSeqRef.current) {
        return
      }

      setTermuxApiOnline(true)
      setTermuxLog(`termux_api_status (${status.path}):\n${toPrettyOutput(status.payload)}`)
    } catch (error) {
      if (seq !== termuxApiCheckSeqRef.current) {
        return
      }

      const rawMessage =
        error instanceof Error ? error.message : 'Unable to reach Termux API'

      if (isPathBaseUrl(cleanBase) && isLikelyNetworkFailure(rawMessage)) {
        for (const candidateBase of buildDirectBaseCandidates(TERMUX_API_DEFAULT_PORT)) {
          if (candidateBase === cleanBase) {
            continue
          }

          try {
            const status = await loadTermuxApiStatus(candidateBase)

            if (seq !== termuxApiCheckSeqRef.current) {
              return
            }

            setTermuxApiUrl(candidateBase)
            setTermuxApiUrlInput(candidateBase)
            setTermuxApiOnline(true)
            setTermuxApiError('')
            setTermuxLog(
              `termux_api_status (${status.path}):\n${toPrettyOutput(status.payload)}`,
            )
            return
          } catch {
            continue
          }
        }
      }

      setTermuxApiOnline(false)
      setTermuxApiError(humanizeConnectionError(rawMessage, 'Termux API'))
    } finally {
      if (seq === termuxApiCheckSeqRef.current) {
        setIsCheckingTermuxApi(false)
      }
    }
  }, [])

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [activeChatId, activeChat?.messages.length, isResponding])

  useEffect(() => {
    const textarea = composerTextareaRef.current
    if (!textarea) {
      return
    }

    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 180)}px`
  }, [inputValue])

  useEffect(() => {
    if (!useKiraBackend) {
      return
    }

    void checkKiraNow(kiraBaseUrl)
  }, [useKiraBackend, kiraBaseUrl, checkKiraNow])

  useEffect(() => {
    if (!useKiraBackend || kiraStatus || isCheckingKira) {
      return
    }

    const intervalId = globalThis.setInterval(() => {
      void checkKiraNow(kiraBaseUrl)
    }, 7000)

    return () => {
      globalThis.clearInterval(intervalId)
    }
  }, [useKiraBackend, kiraStatus, isCheckingKira, checkKiraNow, kiraBaseUrl])

  useEffect(() => {
    if (backupProvider !== 'ollama') {
      return
    }

    void checkOllamaNow(ollamaBaseUrl)
  }, [backupProvider, ollamaBaseUrl, checkOllamaNow])

  useEffect(() => {
    if (backupProvider !== 'ollama') {
      return
    }

    void checkLocalModelsNow()
  }, [backupProvider, checkLocalModelsNow])

  useEffect(() => {
    if (backupProvider !== 'ollama' || ollamaOnline || isCheckingOllama) {
      return
    }

    const intervalId = globalThis.setInterval(() => {
      void checkOllamaNow(ollamaBaseUrl)
    }, 9000)

    return () => {
      globalThis.clearInterval(intervalId)
    }
  }, [backupProvider, ollamaOnline, isCheckingOllama, checkOllamaNow, ollamaBaseUrl])

  useEffect(() => {
    void checkTermuxBridgeNow(termuxBridgeUrl)
  }, [termuxBridgeUrl, checkTermuxBridgeNow])

  useEffect(() => {
    if (termuxBridgeOnline || isCheckingTermuxBridge) {
      return
    }

    const intervalId = globalThis.setInterval(() => {
      void checkTermuxBridgeNow(termuxBridgeUrl)
    }, 10000)

    return () => {
      globalThis.clearInterval(intervalId)
    }
  }, [
    termuxBridgeOnline,
    isCheckingTermuxBridge,
    checkTermuxBridgeNow,
    termuxBridgeUrl,
  ])

  useEffect(() => {
    void checkTermuxApiNow(termuxApiUrl)
  }, [termuxApiUrl, checkTermuxApiNow])

  useEffect(() => {
    if (termuxApiOnline || isCheckingTermuxApi) {
      return
    }

    const intervalId = globalThis.setInterval(() => {
      void checkTermuxApiNow(termuxApiUrl)
    }, 12000)

    return () => {
      globalThis.clearInterval(intervalId)
    }
  }, [termuxApiOnline, isCheckingTermuxApi, checkTermuxApiNow, termuxApiUrl])

  useEffect(() => {
    if (darkMode) {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.documentElement.style.colorScheme = 'dark'
    } else {
      document.documentElement.removeAttribute('data-theme')
      document.documentElement.style.colorScheme = 'light'
    }
  }, [darkMode])

  useEffect(() => {
    writeStoredSettings({
      useKiraBackend,
      feedChat,
      autoFailover,
      backupProvider,
      kiraBaseUrl,
      ollamaBaseUrl,
      ollamaModel,
      trainSource,
      termuxBridgeUrl,
      termuxApiUrl,
      termuxBridgeCommandPath,
      termuxCommand,
      termuxApiMethod,
      termuxApiActionPath,
      termuxPayloadInput,
      darkMode,
    })
  }, [
    useKiraBackend,
    feedChat,
    autoFailover,
    backupProvider,
    kiraBaseUrl,
    ollamaBaseUrl,
    ollamaModel,
    trainSource,
    termuxBridgeUrl,
    termuxApiUrl,
    termuxBridgeCommandPath,
    termuxCommand,
    termuxApiMethod,
    termuxApiActionPath,
    termuxPayloadInput,
    darkMode,
  ])

  const createNewChat = () => {
    const chat = createChat()
    setChats((prevChats) => [chat, ...prevChats])
    setActiveChatId(chat.id)
    setInputValue('')

    if ((globalThis.innerWidth ?? 1200) < 900) {
      setIsSidebarOpen(false)
    }
  }

  const selectChat = (chatId) => {
    setActiveChatId(chatId)

    if ((globalThis.innerWidth ?? 1200) < 900) {
      setIsSidebarOpen(false)
    }
  }

  const handleCheckKira = () => {
    const normalized = normalizeBaseUrl(kiraBaseUrlInput, '/kira-api')
    setKiraBaseUrlInput(normalized)

    if (normalized !== kiraBaseUrl) {
      setKiraBaseUrl(normalized)
      return
    }

    if (useKiraBackend) {
      void checkKiraNow(normalized)
    }
  }

  const handleCheckOllama = () => {
    const normalized = normalizeBaseUrl(ollamaBaseUrlInput, '/ollama-api')
    setOllamaBaseUrlInput(normalized)

    if (normalized !== ollamaBaseUrl) {
      setOllamaBaseUrl(normalized)
      return
    }

    if (backupProvider === 'ollama') {
      void checkOllamaNow(normalized)
      void checkLocalModelsNow()
    }
  }

  const handleCheckTermuxBridge = () => {
    const normalized = normalizeBaseUrl(termuxBridgeUrlInput, '/termux-bridge')
    setTermuxBridgeUrlInput(normalized)

    if (normalized !== termuxBridgeUrl) {
      setTermuxBridgeUrl(normalized)
      return
    }

    void checkTermuxBridgeNow(normalized)
  }

  const handleCheckTermuxApi = () => {
    const normalized = normalizeBaseUrl(termuxApiUrlInput, '/termux-api')
    setTermuxApiUrlInput(normalized)

    if (normalized !== termuxApiUrl) {
      setTermuxApiUrl(normalized)
      return
    }

    void checkTermuxApiNow(normalized)
  }

  const runTermuxBridgeCommandNow = async (commandOverride) => {
    if (isRunningTermuxCommand || isRunningTermuxApiAction) {
      setTermuxLog('A Termux action is already running.')
      return
    }

    const resolvedPath = normalizePathSegment(termuxBridgeCommandPath, '/api/run')
    const resolvedCommand = (commandOverride ?? termuxCommand).trim()
    setTermuxBridgeCommandPath(resolvedPath)
    setTermuxCommand(resolvedCommand)

    if (!resolvedCommand) {
      setTermuxLog('Bridge command is required.')
      return
    }

    setIsRunningTermuxCommand(true)
    setTermuxLog(`Running bridge command (${resolvedPath})...`)

    try {
      const result = await runTermuxBridgeCommand({
        baseUrl: termuxBridgeUrl,
        commandPath: resolvedPath,
        command: resolvedCommand,
      })
      setTermuxBridgeOnline(true)
      setTermuxBridgeError('')
      setTermuxLog(`bridge_result (${result.path}):\n${toPrettyOutput(result.payload)}`)
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to run bridge command'
      setTermuxBridgeOnline(false)
      setTermuxBridgeError(humanizeConnectionError(rawMessage, 'Termux bridge'))
      setTermuxLog(`bridge_error: ${rawMessage}`)
    } finally {
      setIsRunningTermuxCommand(false)
    }
  }

  const runTermuxApiActionNow = async (actionOverride = {}) => {
    if (isRunningTermuxCommand || isRunningTermuxApiAction) {
      setTermuxLog('A Termux action is already running.')
      return
    }

    const resolvedMethod =
      (actionOverride.method ?? termuxApiMethod).toString().toUpperCase() === 'POST'
        ? 'POST'
        : 'GET'
    const resolvedPath = normalizePathSegment(
      actionOverride.path ?? termuxApiActionPath,
      '/battery-status',
    )
    const resolvedPayloadInput = (actionOverride.payload ?? termuxPayloadInput).trim()

    let payload
    if (resolvedMethod !== 'GET') {
      try {
        payload = parseOptionalPayload(resolvedPayloadInput)
      } catch (error) {
        const rawMessage =
          error instanceof Error ? error.message : 'Invalid Termux payload'
        setTermuxLog(`termux_api_error: ${rawMessage}`)
        return
      }
    }

    setTermuxApiMethod(resolvedMethod)
    setTermuxApiActionPath(resolvedPath)
    setTermuxPayloadInput(resolvedPayloadInput)
    setIsRunningTermuxApiAction(true)
    setTermuxLog(`Running Termux API action (${resolvedMethod} ${resolvedPath})...`)

    try {
      const result = await runTermuxApiAction({
        baseUrl: termuxApiUrl,
        actionPath: resolvedPath,
        method: resolvedMethod,
        payload,
      })
      setTermuxApiOnline(true)
      setTermuxApiError('')
      setTermuxLog(`termux_api_result (${resolvedMethod} ${result.path}):\n${toPrettyOutput(result.payload)}`)
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to run Termux API action'
      setTermuxApiOnline(false)
      setTermuxApiError(humanizeConnectionError(rawMessage, 'Termux API'))
      setTermuxLog(`termux_api_error: ${rawMessage}`)
    } finally {
      setIsRunningTermuxApiAction(false)
    }
  }

  const handleRunTermuxQuickAction = (action) => {
    setTermuxApiMethod(action.method)
    setTermuxApiActionPath(action.path)
    setTermuxPayloadInput(action.payload)
    void runTermuxApiActionNow(action)
  }

  const feedTrainingNote = async (noteOverride) => {
    if (!useKiraBackend) {
      setTrainingLog('Enable the primary Kira runtime before feeding training data.')
      return false
    }

    if (isTrainingFeedRunning || isTrainingAppendRunning) {
      setTrainingLog('Training action already running. Wait for current job to finish.')
      return false
    }

    const note = (noteOverride ?? trainNote).trim()
    if (!note) {
      setTrainingLog('Training note is required.')
      return false
    }

    const payload = {
      note,
      event_type: trainEventType,
      source: trainSource.trim() || 'agent_kyra_train_ui',
      auto_append: trainAutoAppend,
      velocity: parseFloatInput(trainVelocity, 0.74, 0.0, 1.0),
      ttl: parseIntegerInput(trainTtlSeconds, 7200, 60, 604800),
    }

    const cleanChannel = trainChannel.trim()
    if (cleanChannel) {
      payload.channel = cleanChannel
    }

    setIsTrainingFeedRunning(true)
    setTrainingLog('Feeding training event...')

    try {
      const result = await sendTrainingFeed({
        baseUrl: kiraBaseUrl,
        payload,
      })
      setTrainingLog(`feed_result:\n${JSON.stringify(result, null, 2)}`)
      setKiraError('')
      if (!noteOverride) {
        setTrainNote('')
      }
      void checkKiraNow(kiraBaseUrl)
      return true
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to feed training event'
      setTrainingLog(`feed_error: ${rawMessage}`)
      setKiraError(humanizeConnectionError(rawMessage, 'Kira'))
      return false
    } finally {
      setIsTrainingFeedRunning(false)
    }
  }

  const runTrainingAppendNow = async () => {
    if (!useKiraBackend) {
      setTrainingLog('Enable the primary Kira runtime before running append.')
      return false
    }

    if (isTrainingFeedRunning || isTrainingAppendRunning) {
      setTrainingLog('Training action already running. Wait for current job to finish.')
      return false
    }

    setIsTrainingAppendRunning(true)
    setTrainingLog('Running local append training...')

    const payload = {
      append_max_new_events: parseIntegerInput(trainMaxEvents, 1200, 1, 20000),
      append_max_new_quality: parseIntegerInput(trainMaxQuality, 400, 1, 10000),
      append_scan_all: trainScanMode === 'all',
    }

    try {
      const result = await runTrainingAppend({
        baseUrl: kiraBaseUrl,
        payload,
      })
      setTrainingLog(`append_result:\n${JSON.stringify(result, null, 2)}`)
      setKiraError('')
      void checkKiraNow(kiraBaseUrl)
      return true
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : 'Unable to run append training'
      setTrainingLog(`append_error: ${rawMessage}`)
      setKiraError(humanizeConnectionError(rawMessage, 'Kira'))
      return false
    } finally {
      setIsTrainingAppendRunning(false)
    }
  }

  const handleFeedLastAnswerForTraining = () => {
    if (!latestAssistantMessage?.content) {
      setTrainingLog('No assistant answer available to feed.')
      return
    }

    const compactReply = latestAssistantMessage.content.trim().slice(0, 1400)
    setTrainEventType('fact')
    void feedTrainingNote(`assistant_answer:${compactReply}`)
  }

  const runKnowledgeUpgradeNow = async () => {
    if (!useKiraBackend) {
      setTrainingLog('Enable the primary Kira runtime before upgrading knowledge base.')
      return
    }

    if (isTrainingFeedRunning || isTrainingAppendRunning) {
      setTrainingLog('Training action already running. Wait for current job to finish.')
      return
    }

    const manualNote = trainNote.trim()
    const autoNote = latestAssistantMessage?.content?.trim()
      ? `assistant_answer:${latestAssistantMessage.content.trim().slice(0, 1400)}`
      : `kb_upgrade:${new Date().toISOString()}`
    const resolvedNote = manualNote || autoNote

    setTrainingLog('Running one-click KB upgrade (feed + append)...')

    const feedOk = await feedTrainingNote(resolvedNote)
    if (!feedOk) {
      return
    }

    setTrainEventType('fact')
    void runTrainingAppendNow()
  }

  const sendMessage = async (forcedText) => {
    if (!activeChat || isResponding) {
      return
    }

    const source = forcedText ?? inputValue
    const content = source.trim()

    if (!content) {
      return
    }

    const chatId = activeChat.id
    const nextTitle =
      activeChat.title === DEFAULT_CHAT_TITLE ? shortenTitle(content) : activeChat.title

    const userMessage = {
      id: makeId(),
      role: 'user',
      content,
    }

    setChats((prevChats) =>
      prevChats.map((chat) => {
        if (chat.id !== chatId) {
          return chat
        }

        return {
          ...chat,
          title: nextTitle,
          messages: [...chat.messages, userMessage],
        }
      }),
    )

    setInputValue('')
    setIsResponding(true)

    let assistantMessage
    let primaryReason = ''

    try {
      if (useKiraBackend) {
        const chatResponse = await sendKiraPrompt({
          baseUrl: kiraBaseUrl,
          prompt: content,
          model: modelOverride.trim() || undefined,
          feedChat,
        })

        if (chatResponse && chatResponse.ok === false) {
          throw new Error(chatResponse.error ?? 'Kira returned a failed response')
        }

        const responseText = (chatResponse?.response ?? '').toString().trim()
        setKiraError('')

        assistantMessage = {
          id: makeId(),
          role: 'assistant',
          content: responseText || 'No text response was returned by Kira.',
          meta: {
            provider: (chatResponse?.provider ?? kiraStatus?.chat?.provider ?? 'kira')
              .toString(),
            model: (chatResponse?.model ?? kiraStatus?.chat?.model ?? '').toString(),
            route: 'primary',
            decisionMode: (chatResponse?.decision_mode ?? '').toString(),
            decisionConfidence: safeNumber(chatResponse?.decision_confidence),
            latencyMs: safeNumber(chatResponse?.latency_ms),
          },
        }
      }
    } catch (error) {
      primaryReason =
        error instanceof Error ? error.message : 'Primary Kira request failed'
      setKiraStatus(null)
      setKiraError(humanizeConnectionError(primaryReason, 'Kira'))
    }

    if (!assistantMessage && backupProvider === 'ollama' && (autoFailover || !useKiraBackend)) {
      try {
        const backupResponse = await sendOllamaPrompt({
          baseUrl: ollamaBaseUrl,
          prompt: content,
          model: ollamaModel,
        })

        const responseText = (backupResponse?.response ?? '').toString().trim()
        const backupPrefix = primaryReason
          ? 'Primary local engine is offline. Served by Ollama backup.\n\n'
          : ''

        setOllamaOnline(true)
        setOllamaError('')

        assistantMessage = {
          id: makeId(),
          role: 'assistant',
          content: responseText
            ? `${backupPrefix}${responseText}`
            : `${backupPrefix}Ollama backup returned an empty response.`,
          meta: {
            provider: 'ollama',
            model: (backupResponse?.model ?? ollamaModel).toString(),
            route: primaryReason ? 'backup' : 'direct-backup',
            decisionMode: primaryReason ? 'failover' : 'backup_primary',
            decisionConfidence: null,
            latencyMs: null,
          },
        }
      } catch (error) {
        const backupReason =
          error instanceof Error ? error.message : 'Backup Ollama request failed'
        setOllamaOnline(false)
        setOllamaError(humanizeConnectionError(backupReason, 'Ollama'))
      }
    }

    if (!assistantMessage) {
      await sleep(240)
      const fallback = buildLocalFallbackReply(content)
      const routeMessage = primaryReason
        ? 'Primary local engine is offline. You are getting a built-in fallback response.\n\n'
        : ''

      assistantMessage = {
        id: makeId(),
        role: 'assistant',
        content: `${routeMessage}${fallback}`,
        meta: {
          provider: 'local',
          model: 'local-rules',
          route: primaryReason ? 'last-resort' : 'direct-local',
          decisionMode: 'fallback',
          decisionConfidence: null,
          latencyMs: null,
        },
      }
    }

    setChats((prevChats) =>
      prevChats.map((chat) =>
        chat.id === chatId
          ? {
              ...chat,
              title: nextTitle,
              messages: [...chat.messages, assistantMessage],
            }
          : chat,
      ),
    )

    if (isFirebaseConfigured) {
      const backupMessages = [...activeChat.messages, userMessage, assistantMessage]

      void backupChatToFirebase({
        chatId,
        title: nextTitle,
        messages: backupMessages,
      })
        .then(() => {
          setFirebaseSyncError('')
          setFirebaseLastSyncAt(new Date().toISOString())
        })
        .catch((error) => {
          const reason = error instanceof Error ? error.message : 'Firebase sync failed'
          setFirebaseSyncError(reason)
        })
    }

    setIsResponding(false)
  }

  const handleSubmit = (event) => {
    event.preventDefault()
    void sendMessage()
  }

  const handleComposerKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  const backendStateText = !useKiraBackend
    ? 'bypassed'
    : isCheckingKira
      ? 'checking'
      : kiraStatus
        ? 'connected'
        : 'offline'

  const backupStateText =
    backupProvider === 'none'
      ? 'disabled'
      : backupProvider === 'local'
        ? 'local'
        : isCheckingOllama
          ? 'checking'
          : ollamaOnline
            ? 'ready'
            : 'offline'

  const localControlStateText =
    isCheckingLocalModels ||
    isRunningLocalRuntimeAction ||
    isPullingLocalModel ||
    isTestingBackupModel
      ? 'checking'
      : localControlAvailable === true
        ? 'ready'
        : localControlAvailable === false
          ? 'offline'
          : 'idle'

  const cloudBackupStateText = !isFirebaseConfigured
    ? 'disabled'
    : firebaseSyncError
      ? 'offline'
      : 'ready'

  const appendRuntime = kiraStatus?.append_runtime ?? null
  const midiRuntime = kiraStatus?.midi_runtime ?? null
  const trainingStateText = !useKiraBackend
    ? 'disabled'
    : isTrainingFeedRunning ||
        isTrainingAppendRunning ||
        appendRuntime?.running ||
        midiRuntime?.running
      ? 'running'
      : kiraStatus
        ? 'ready'
        : 'offline'

  const termuxBridgeStateText = isCheckingTermuxBridge
    ? 'checking'
    : termuxBridgeOnline === true
      ? 'ready'
      : termuxBridgeOnline === false
        ? 'offline'
        : 'idle'

  const termuxApiStateText = isCheckingTermuxApi
    ? 'checking'
    : termuxApiOnline === true
      ? 'ready'
      : termuxApiOnline === false
        ? 'offline'
        : 'idle'

  const extrasStateText =
    termuxBridgeStateText === 'ready' && termuxApiStateText === 'ready'
      ? 'ready'
      : termuxBridgeStateText === 'checking' || termuxApiStateText === 'checking'
        ? 'checking'
        : termuxBridgeStateText === 'offline' || termuxApiStateText === 'offline'
          ? 'offline'
          : 'idle'

  return (
    <div className="app-shell">
      <aside className={`sidebar ${isSidebarOpen ? 'open' : ''}`}>
        <div className="brand-block">
          <img src="/aikyralogo.png" alt="Agent Kyra logo" className="brand-logo" />
          <div>
            <h1>Agent Kyra</h1>
            <p>Performance & Security V2</p>
          </div>
          <button
            type="button"
            onClick={() => setDarkMode(!darkMode)}
            style={{
              marginLeft: 'auto',
              border: '1px solid var(--input-border)',
              borderRadius: '8px',
              background: 'var(--input-bg)',
              color: 'var(--text-primary)',
              padding: '0.4rem 0.6rem',
              cursor: 'pointer',
              fontSize: '1.2rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'background 0.3s ease',
            }}
            aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {darkMode ? '☀️' : '🌙'}
          </button>
        </div>

        <button className="new-chat-btn" onClick={createNewChat}>
          + New chat
        </button>

        <section className="backend-card" aria-label="Backend controls">
          <div className="backend-title-row">
            <h2>Primary runtime</h2>
            <span
              className={`backend-badge ${
                backendStateText === 'connected'
                  ? 'online'
                  : backendStateText === 'checking'
                    ? 'checking'
                    : backendStateText === 'bypassed'
                      ? 'neutral'
                      : 'offline'
              }`}
            >
              {backendStateText}
            </span>
          </div>

          <label className="backend-toggle">
            <input
              type="checkbox"
              checked={useKiraBackend}
              onChange={(event) => setUseKiraBackend(event.target.checked)}
            />
            Use existing `my ai` Kira API
          </label>

          <div className="backend-url-row">
            <input
              value={kiraBaseUrlInput}
              onChange={(event) => setKiraBaseUrlInput(event.target.value)}
              disabled={!useKiraBackend || isCheckingKira}
              placeholder="/kira-api or http://192.168.x.x:8787"
            />
            <button
              type="button"
              onClick={handleCheckKira}
              disabled={!useKiraBackend || isCheckingKira}
            >
              Check
            </button>
          </div>

          <div className="runtime-actions">
            <button
              type="button"
              onClick={() => void runLocalRuntimeActionNow('start-kira')}
              disabled={
                isRunningLocalRuntimeAction || isPullingLocalModel || isTestingBackupModel
              }
            >
              {isRunningLocalRuntimeAction ? 'Running...' : 'Start Kira'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => void runLocalRuntimeActionNow('stop-kira')}
              disabled={
                isRunningLocalRuntimeAction || isPullingLocalModel || isTestingBackupModel
              }
            >
              Stop Kira
            </button>
          </div>

          {useKiraBackend && kiraStatus ? (
            <div className="backend-stats">
              <span>provider: {kiraStatus.chat?.provider ?? 'kira'}</span>
              <span>model: {kiraStatus.chat?.model ?? '-'}</span>
              <span>events: {kiraStatus.events_count ?? '-'}</span>
              <span>quality: {kiraStatus.quality_count ?? '-'}</span>
            </div>
          ) : null}

          {kiraError ? <p className="backend-error">{kiraError}</p> : null}
          {localControlError ? <p className="backend-error">{localControlError}</p> : null}

          {!kiraStatus && useKiraBackend ? (
            <p className="backend-hint">
              One-command launch: `npm run kira:start` (alias: `npm run mobile`)
            </p>
          ) : null}
        </section>

        <section className="backend-card backup-card" aria-label="Backup controls">
          <div className="backend-title-row">
            <h2>Backup route</h2>
            <span
              className={`backend-badge ${
                backupStateText === 'ready'
                  ? 'online'
                  : backupStateText === 'checking'
                    ? 'checking'
                    : backupStateText === 'local'
                      ? 'neutral'
                      : backupStateText === 'disabled'
                        ? 'disabled'
                        : 'offline'
              }`}
            >
              {backupStateText}
            </span>
          </div>

          <label className="backend-toggle">
            <input
              type="checkbox"
              checked={autoFailover}
              onChange={(event) => setAutoFailover(event.target.checked)}
            />
            Auto failover when primary fails
          </label>

          <div className="backend-select-row">
            <label htmlFor="backup-provider">Backup provider</label>
            <select
              id="backup-provider"
              value={backupProvider}
              onChange={(event) => setBackupProvider(event.target.value)}
            >
              <option value="ollama">Ollama backup</option>
              <option value="local">Local rules backup</option>
              <option value="none">Disabled</option>
            </select>
          </div>

          {backupProvider === 'ollama' ? (
            <>
              <div className="backend-url-row">
                <input
                  value={ollamaBaseUrlInput}
                  onChange={(event) => setOllamaBaseUrlInput(event.target.value)}
                  disabled={isCheckingOllama}
                  placeholder="/ollama-api or http://192.168.x.x:11434"
                />
                <button type="button" onClick={handleCheckOllama} disabled={isCheckingOllama}>
                  Check
                </button>
              </div>

              <div className="runtime-actions">
                <button
                  type="button"
                  onClick={() => void runLocalRuntimeActionNow('start-ollama')}
                  disabled={
                    isRunningLocalRuntimeAction || isPullingLocalModel || isTestingBackupModel
                  }
                >
                  {isRunningLocalRuntimeAction ? 'Running...' : 'Start Ollama'}
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void checkLocalModelsNow()}
                  disabled={
                    isCheckingLocalModels ||
                    isRunningLocalRuntimeAction ||
                    isPullingLocalModel ||
                    isTestingBackupModel
                  }
                >
                  {isCheckingLocalModels ? 'Scanning...' : 'Scan local models'}
                </button>
              </div>

              <p className="backend-manifest">
                Local control: {localControlStateText}. Local models: {backupModelOptions.length}.{' '}
                Ollama daemon:{' '}
                {localOllamaRunning === true
                  ? 'running'
                  : localOllamaRunning === false
                    ? 'offline'
                    : 'unknown'}
                .
              </p>

              <div className="backend-select-row">
                <label htmlFor="backup-model-search">Search local model</label>
                <input
                  id="backup-model-search"
                  value={localModelSearch}
                  onChange={(event) => setLocalModelSearch(event.target.value)}
                  placeholder="qwen, llama, deepseek..."
                />
              </div>

              <div className="backend-select-row">
                <label htmlFor="backup-model-pull">Get other model</label>
                <div className="backend-url-row">
                  <input
                    id="backup-model-pull"
                    value={localModelPullInput}
                    onChange={(event) => setLocalModelPullInput(event.target.value)}
                    placeholder="qwen2.5-coder:7b"
                    disabled={isPullingLocalModel || isRunningLocalRuntimeAction}
                  />
                  <button
                    type="button"
                    onClick={() => void pullLocalModelNow()}
                    disabled={isPullingLocalModel || isRunningLocalRuntimeAction}
                  >
                    {isPullingLocalModel ? 'Downloading...' : 'Download'}
                  </button>
                </div>
              </div>

              <div className="backend-select-row">
                <label htmlFor="backup-model">Backup model</label>
                <select
                  id="backup-model"
                  value={ollamaModel}
                  onChange={(event) => setOllamaModel(event.target.value)}
                >
                  {filteredBackupModelOptions.length > 0 ? (
                    filteredBackupModelOptions.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))
                  ) : (
                    <option value={ollamaModel || ''}>{ollamaModel || 'No local models found'}</option>
                  )}
                </select>
              </div>

              <div className="backend-select-row">
                <label htmlFor="backup-model-test-prompt">Model test prompt</label>
                <textarea
                  id="backup-model-test-prompt"
                  value={localModelTestPrompt}
                  onChange={(event) => setLocalModelTestPrompt(event.target.value)}
                  rows={2}
                  placeholder={DEFAULT_MODEL_TEST_PROMPT}
                  disabled={isTestingBackupModel || isPullingLocalModel}
                />
              </div>

              <div className="runtime-actions">
                <button
                  type="button"
                  onClick={() => void testBackupModelNow()}
                  disabled={isTestingBackupModel || isPullingLocalModel}
                >
                  {isTestingBackupModel ? 'Testing...' : 'Test selected model'}
                </button>
              </div>
            </>
          ) : null}

          {ollamaError && backupProvider === 'ollama' ? (
            <p className="backend-error">{ollamaError}</p>
          ) : null}
          {backupProvider === 'ollama' ? (
            <pre className="training-log backend-log">{localControlLog}</pre>
          ) : null}

          <p className="backend-manifest">
            Fallback order: primary {useKiraBackend ? 'Kira API' : 'disabled'} -&gt;{' '}
            {backupProvider === 'none' ? 'local rules' : backupProvider}.
          </p>
        </section>

        <section className="backend-card" aria-label="Cloud backup">
          <div className="backend-title-row">
            <h2>Cloud backup</h2>
            <span
              className={`backend-badge ${
                cloudBackupStateText === 'ready'
                  ? 'online'
                  : cloudBackupStateText === 'disabled'
                    ? 'disabled'
                    : 'offline'
              }`}
            >
              {cloudBackupStateText}
            </span>
          </div>

          {isFirebaseConfigured ? (
            <p className="backend-manifest">
              Firestore collection: `agent_kyra_chats` (auto sync per reply).
            </p>
          ) : (
            <p className="backend-hint">
              Set `VITE_FIREBASE_*` env vars to enable Firestore backups.
            </p>
          )}

          {firebaseSyncError ? (
            <p className="backend-error">Last sync failed: {firebaseSyncError}</p>
          ) : null}

          {firebaseLastSyncAt ? (
            <p className="backend-manifest">
              Last sync: {new Date(firebaseLastSyncAt).toLocaleTimeString()}
            </p>
          ) : null}
        </section>

        <section className="backend-card extras-card" aria-label="Settings and extras">
          <div className="backend-title-row">
            <h2>Settings &amp; extras</h2>
            <span
              className={`backend-badge ${
                extrasStateText === 'ready'
                  ? 'online'
                  : extrasStateText === 'checking'
                    ? 'checking'
                    : extrasStateText === 'offline'
                      ? 'offline'
                      : 'neutral'
              }`}
            >
              {extrasStateText}
            </span>
          </div>

          <p className="backend-manifest">
            Termux bridge + Termux API connection panel for Android extras.
          </p>

          <div className="extras-status-grid">
            <span>bridge: {termuxBridgeStateText}</span>
            <span>termux api: {termuxApiStateText}</span>
          </div>

          <div className="training-field">
            <label htmlFor="termux-bridge-url">Termux bridge URL</label>
            <div className="backend-url-row">
              <input
                id="termux-bridge-url"
                value={termuxBridgeUrlInput}
                onChange={(event) => setTermuxBridgeUrlInput(event.target.value)}
                disabled={isCheckingTermuxBridge}
                placeholder="/termux-bridge or http://192.168.x.x:8020"
              />
              <button
                type="button"
                onClick={handleCheckTermuxBridge}
                disabled={isCheckingTermuxBridge}
              >
                Check
              </button>
            </div>
          </div>

          <div className="training-grid-two">
            <div className="training-field">
              <label htmlFor="termux-bridge-path">Bridge command path</label>
              <input
                id="termux-bridge-path"
                value={termuxBridgeCommandPath}
                onChange={(event) => setTermuxBridgeCommandPath(event.target.value)}
                placeholder="/api/run"
              />
            </div>

            <div className="training-field">
              <label htmlFor="termux-command">Bridge command</label>
              <div className="backend-url-row">
                <input
                  id="termux-command"
                  value={termuxCommand}
                  onChange={(event) => setTermuxCommand(event.target.value)}
                  disabled={isRunningTermuxCommand || isRunningTermuxApiAction}
                  placeholder="termux-battery-status"
                />
                <button
                  type="button"
                  onClick={() => void runTermuxBridgeCommandNow()}
                  disabled={isRunningTermuxCommand || isRunningTermuxApiAction}
                >
                  {isRunningTermuxCommand ? 'Running...' : 'Run'}
                </button>
              </div>
            </div>
          </div>

          <div className="training-field">
            <label htmlFor="termux-api-url">Termux API URL</label>
            <div className="backend-url-row">
              <input
                id="termux-api-url"
                value={termuxApiUrlInput}
                onChange={(event) => setTermuxApiUrlInput(event.target.value)}
                disabled={isCheckingTermuxApi}
                placeholder="/termux-api or http://192.168.x.x:8020"
              />
              <button
                type="button"
                onClick={handleCheckTermuxApi}
                disabled={isCheckingTermuxApi}
              >
                Check
              </button>
            </div>
          </div>

          <div className="training-grid-two">
            <div className="training-field">
              <label htmlFor="termux-api-method">Termux API method</label>
              <select
                id="termux-api-method"
                value={termuxApiMethod}
                onChange={(event) => setTermuxApiMethod(event.target.value)}
              >
                <option value="GET">GET</option>
                <option value="POST">POST</option>
              </select>
            </div>

            <div className="training-field">
              <label htmlFor="termux-api-path">Termux API path</label>
              <input
                id="termux-api-path"
                value={termuxApiActionPath}
                onChange={(event) => setTermuxApiActionPath(event.target.value)}
                placeholder="/battery-status"
              />
            </div>
          </div>

          <div className="training-field">
            <label htmlFor="termux-api-payload">Payload JSON (POST optional)</label>
            <textarea
              id="termux-api-payload"
              value={termuxPayloadInput}
              onChange={(event) => setTermuxPayloadInput(event.target.value)}
              rows={2}
              placeholder='{"provider":"network"}'
              disabled={isRunningTermuxCommand || isRunningTermuxApiAction}
            />
          </div>

          <div className="termux-action-row">
            <button
              type="button"
              onClick={() => void runTermuxApiActionNow()}
              disabled={isRunningTermuxCommand || isRunningTermuxApiAction}
            >
              {isRunningTermuxApiAction ? 'Running...' : 'Run API action'}
            </button>
          </div>

          <div className="termux-quick-actions">
            {TERMUX_QUICK_ACTIONS.map((action) => (
              <button
                key={action.key}
                type="button"
                className="ghost"
                onClick={() => handleRunTermuxQuickAction(action)}
                disabled={isRunningTermuxCommand || isRunningTermuxApiAction}
              >
                {action.label}
              </button>
            ))}
          </div>

          {termuxBridgeError ? <p className="backend-error">{termuxBridgeError}</p> : null}
          {termuxApiError ? <p className="backend-error">{termuxApiError}</p> : null}

          <p className="backend-hint">
            On real phone, use your computer LAN IP for bridge/API host if proxy path fails.
          </p>
          <pre className="training-log termux-log">{termuxLog}</pre>
        </section>

        <section className="backend-card training-card" aria-label="Kyra training controls">
          <div className="backend-title-row">
            <h2>Kyra training</h2>
            <span
              className={`backend-badge ${
                trainingStateText === 'ready'
                  ? 'online'
                  : trainingStateText === 'running'
                    ? 'checking'
                    : trainingStateText === 'disabled'
                      ? 'disabled'
                      : 'offline'
              }`}
            >
              {trainingStateText}
            </span>
          </div>

          <p className="backend-manifest">
            Dataset baseline: {kiraStatus?.events_count ?? '-'} events /{' '}
            {kiraStatus?.quality_count ?? '-'} quality cases
          </p>

          <div className="training-runtime-grid">
            <span>append runs: {appendRuntime?.run_count ?? 0}</span>
            <span>append exit: {appendRuntime?.last_exit_code ?? '-'}</span>
            <span>midi runs: {midiRuntime?.run_count ?? 0}</span>
            <span>
              mobile feed: {kiraStatus?.mobile_feed_timeline_count ?? '-'}
            </span>
          </div>

          <div className="training-field">
            <label htmlFor="train-note">Training note</label>
            <textarea
              id="train-note"
              value={trainNote}
              onChange={(event) => setTrainNote(event.target.value)}
              placeholder="fact:intent:user asks for secure android deployment with failover backups"
              rows={3}
              disabled={!useKiraBackend || isTrainingFeedRunning || isTrainingAppendRunning}
            />
          </div>

          <div className="training-grid-two">
            <div className="training-field">
              <label htmlFor="train-event-type">Event type</label>
              <select
                id="train-event-type"
                value={trainEventType}
                onChange={(event) => setTrainEventType(event.target.value)}
              >
                <option value="fact">fact</option>
                <option value="intent">intent</option>
                <option value="constraint">constraint</option>
                <option value="preference">preference</option>
                <option value="tool">tool</option>
              </select>
            </div>

            <div className="training-field">
              <label htmlFor="train-channel">Channel (optional)</label>
              <input
                id="train-channel"
                value={trainChannel}
                onChange={(event) => setTrainChannel(event.target.value)}
                placeholder="scene, user_prefs, venue_rules..."
              />
            </div>
          </div>

          <div className="training-grid-two">
            <div className="training-field">
              <label htmlFor="train-source">Source</label>
              <input
                id="train-source"
                value={trainSource}
                onChange={(event) => setTrainSource(event.target.value)}
                placeholder="agent_kyra_train_ui"
              />
            </div>

            <div className="training-grid-two compact">
              <div className="training-field">
                <label htmlFor="train-velocity">Velocity</label>
                <input
                  id="train-velocity"
                  value={trainVelocity}
                  onChange={(event) => setTrainVelocity(event.target.value)}
                  placeholder="0.74"
                />
              </div>

              <div className="training-field">
                <label htmlFor="train-ttl">TTL sec</label>
                <input
                  id="train-ttl"
                  value={trainTtlSeconds}
                  onChange={(event) => setTrainTtlSeconds(event.target.value)}
                  placeholder="7200"
                />
              </div>
            </div>
          </div>

          <label className="backend-toggle">
            <input
              type="checkbox"
              checked={trainAutoAppend}
              onChange={(event) => setTrainAutoAppend(event.target.checked)}
            />
            Auto append after feed
          </label>

          <div className="training-grid-two">
            <div className="training-field">
              <label htmlFor="train-max-events">Append max events</label>
              <input
                id="train-max-events"
                value={trainMaxEvents}
                onChange={(event) => setTrainMaxEvents(event.target.value)}
                placeholder="1200"
              />
            </div>

            <div className="training-field">
              <label htmlFor="train-max-quality">Append max quality</label>
              <input
                id="train-max-quality"
                value={trainMaxQuality}
                onChange={(event) => setTrainMaxQuality(event.target.value)}
                placeholder="400"
              />
            </div>
          </div>

          <div className="training-field">
            <label htmlFor="train-scan-mode">Scan mode</label>
            <select
              id="train-scan-mode"
              value={trainScanMode}
              onChange={(event) => setTrainScanMode(event.target.value)}
            >
              <option value="latest">Latest timeline only</option>
              <option value="all">Scan all timelines</option>
            </select>
          </div>

          <div className="training-actions">
            <button
              type="button"
              onClick={() => void feedTrainingNote()}
              disabled={!useKiraBackend || isTrainingFeedRunning || isTrainingAppendRunning}
            >
              {isTrainingFeedRunning ? 'Feeding...' : 'Feed training data'}
            </button>

            <button
              type="button"
              className="secondary"
              onClick={() => void runTrainingAppendNow()}
              disabled={!useKiraBackend || isTrainingFeedRunning || isTrainingAppendRunning}
            >
              {isTrainingAppendRunning ? 'Appending...' : 'Run append now'}
            </button>

            <button
              type="button"
              className="secondary"
              onClick={() => void runKnowledgeUpgradeNow()}
              disabled={!useKiraBackend || isTrainingFeedRunning || isTrainingAppendRunning}
            >
              Upgrade KB now
            </button>

            <button
              type="button"
              className="ghost"
              onClick={handleFeedLastAnswerForTraining}
              disabled={
                !useKiraBackend ||
                isTrainingFeedRunning ||
                isTrainingAppendRunning ||
                !latestAssistantMessage
              }
            >
              Feed last answer
            </button>
          </div>

          <pre className="training-log">{trainingLog}</pre>
        </section>

        <nav className="chat-list" aria-label="Chat history">
          {chats.map((chat) => {
            const lastMessage = chat.messages[chat.messages.length - 1]
            const preview = lastMessage
              ? summarizeMessage(lastMessage.content)
              : 'Start a new conversation'

            return (
              <button
                key={chat.id}
                type="button"
                className={`chat-list-item ${
                  chat.id === activeChatId ? 'active' : ''
                }`}
                onClick={() => selectChat(chat.id)}
              >
                <span className="chat-title">{chat.title}</span>
                <span className="chat-preview">{preview}</span>
              </button>
            )
          })}
        </nav>

        <p className="sidebar-note">
          Chat UI supports Kira + backup routing with Termux extras for mobile ops.
        </p>
      </aside>

      <button
        className={`sidebar-overlay ${isSidebarOpen ? 'show' : ''}`}
        type="button"
        aria-label="Close sidebar"
        onClick={() => setIsSidebarOpen(false)}
      />

      <main className="main-panel">
        <header className="chat-header">
          <button
            className="menu-btn"
            type="button"
            aria-label="Open sidebar"
            onClick={() => setIsSidebarOpen(true)}
          >
            <span />
            <span />
            <span />
          </button>

          <div className="header-copy">
            <strong>{activeChat?.title ?? 'Agent Kyra Chat'}</strong>
            <p>
              Primary: {useKiraBackend ? kiraBaseUrl : 'disabled'} | Backup:{' '}
              {backupProvider === 'ollama' ? ollamaBaseUrl : backupProvider}
            </p>
          </div>
        </header>

        <div className={`status-bar status-bar-${backendStateText === 'connected' ? 'online' : backendStateText === 'offline' ? 'offline' : backendStateText === 'checking' ? 'checking' : 'neutral'}`}>
          <div className="status-indicator">
            <span className="status-dot" />
            <span className="status-label">{backendStateText === 'connected' ? 'Kyra Online' : backendStateText === 'offline' ? 'Kyra Offline' : backendStateText === 'checking' ? 'Checking...' : 'Kyra Bypassed'}</span>
          </div>
          <div className="status-details">
            {kiraStatus?.chat?.model && <span className="status-item">📋 Model: {kiraStatus.chat.model}</span>}
            {latestAssistantMessage?.meta?.latencyMs && <span className="status-item">⚡ {latestAssistantMessage.meta.latencyMs}ms</span>}
            {trainingStateText === 'running' && <span className="status-item" title="Training in progress">🎓 Training</span>}
            {backupProvider === 'ollama' && ollamaOnline && <span className="status-item">📦 Ollama ready</span>}
            {kiraError && <span className="status-item status-error">⚠️ {kiraError.substring(0, 50)}{kiraError.length > 50 ? '...' : ''}</span>}
          </div>
        </div>

        <section className="thread" aria-live="polite">
          {activeChat && activeChat.messages.length === 0 ? (
            <div className="empty-state">
              <img src="/aikyralogo.png" alt="Agent Kyra" className="empty-logo" />
              <h2>How can Agent Kyra help today?</h2>
              <p>
                This chat is backed by your `my ai` runtime with failover backups.
              </p>

              <div className="prompt-grid">
                {starterPrompts.map((prompt, index) => (
                  <button
                    key={prompt}
                    type="button"
                    className="prompt-card"
                    onClick={() => void sendMessage(prompt)}
                    style={{ animationDelay: `${index * 0.08}s` }}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-stream">
              {activeChat?.messages.map((message) => (
                <article key={message.id} className={`message ${message.role}`}>
                  {message.role === 'assistant' ? (
                    <img
                      src="/aikyralogo.png"
                      alt="Agent Kyra"
                      className="message-avatar"
                    />
                  ) : null}

                  <div className="message-bubble">
                    <div>{message.content}</div>
                    {message.role === 'assistant' && message.meta ? (
                      <div className="message-meta">{formatMessageMeta(message.meta)}</div>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          )}

          {isResponding ? (
            <article className="message assistant pending" aria-label="Thinking">
              <img
                src="/aikyralogo.png"
                alt="Agent Kyra"
                className="message-avatar"
              />
              <div className="message-bubble typing">
                <span />
                <span />
                <span />
              </div>
            </article>
          ) : null}

          <div ref={threadEndRef} />
        </section>

        <footer className="composer-shell">
          {useKiraBackend ? (
            <div className="composer-tools">
              <label className="composer-toggle">
                <input
                  type="checkbox"
                  checked={feedChat}
                  onChange={(event) => setFeedChat(event.target.checked)}
                />
                feed chat into memory
              </label>

              <select
                value={modelOverride}
                onChange={(event) => setModelOverride(event.target.value)}
              >
                <option value="">primary model: default ({kiraStatus?.chat?.model ?? 'kira'})</option>
                {primaryModelOptions.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <form className="composer" onSubmit={handleSubmit}>
            <textarea
              ref={composerTextareaRef}
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder="Message Agent Kyra..."
              rows={1}
              aria-label="Message composer"
            />

            <button type="submit" disabled={isResponding || !inputValue.trim()}>
              {isResponding ? 'Thinking...' : 'Send'}
            </button>
          </form>

          <p className="composer-meta">
            Routing: primary Kira API with Ollama/local backup failover.
          </p>
        </footer>
      </main>
    </div>
  )
}

export default App
