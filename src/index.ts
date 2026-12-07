import type { Point } from './nowcast'
import { clearTimeout, setInterval, setTimeout } from 'worker-timers'
import { loadRainAtPoint, readPoint } from './nowcast'
import './style.scss'

const RELOAD_MS = 10 * 60 * 1000
const WIDGET_TIMEOUT_MS = 20_000
const THANKS_MS = 8_000
const PIN_TTL_MS = 15 * 60 * 1000
const PIN_PRECISION = 20
const START_KEY = '__yandexPogodaRainStarted'
const PIN_READY_KEY = 'yandex-pogoda-pin-ready'
const MANUAL_LOCATION_KEY = 'weather_manual_user_location'
const THANKS = /Спасибо/

const isNowcastPage = () => location.hostname.endsWith('yandex.ru') && location.pathname.includes('/maps/nowcast')

function claimRun() {
  const page = window as Window & { [START_KEY]?: boolean }
  if (page[START_KEY]) return false
  page[START_KEY] = true
  return true
}

const answerKey = (time: number, point: Point) => `yandex-pogoda-rain:${time}:${point.lat.toFixed(4)}:${point.lon.toFixed(4)}`

function wasAnswered(time: number, point: Point) {
  try {
    return sessionStorage.getItem(answerKey(time, point)) === '1'
  } catch {
    return false
  }
}

function rememberAnswer(time: number, point: Point) {
  try {
    sessionStorage.setItem(answerKey(time, point), '1')
  } catch {
    // Приватный режим без storage не должен ронять проверку.
  }
}

const QUESTION = /Есть осадки|Ид[её]т дождь|Ид[её]т снег/

function inQuestion(button: Element) {
  let node = button.parentElement
  for (let depth = 0; depth < 4 && node; depth += 1) {
    if (QUESTION.test(node.textContent ?? '')) return true
    node = node.parentElement
  }
  return false
}

function findReportButtons() {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button.reportButton')]
  const yes = buttons.find(button => button.dataset.wet === '1' && inQuestion(button))
  const no = buttons.find(button => button.dataset.wet === '0' && inQuestion(button))

  if (!yes || !no) return null
  return { yes, no }
}

function waitForWidget() {
  return new Promise<NonNullable<ReturnType<typeof findReportButtons>> | null>((resolve) => {
    const existing = findReportButtons()
    if (existing) {
      resolve(existing)
      return
    }

    let timer = 0

    const observer = new MutationObserver(() => {
      const widget = findReportButtons()
      if (!widget) return
      observer.disconnect()
      clearTimeout(timer)
      resolve(widget)
    })

    observer.observe(document.documentElement, { childList: true, subtree: true })

    timer = setTimeout(() => {
      observer.disconnect()
      resolve(findReportButtons())
    }, WIDGET_TIMEOUT_MS)
  })
}

const MAP_LAYER = '[class*="AppLayoutTypeMaps_map"]'
const MAP_TOP = '[class*="AppMapsControls_top"]'
const MAP_TABS = '[class*="MapTypeSelector_list"], [class*="MapTypeSelector_container"]'

type Status = {
  title: string
  meta: string
}

let status: Status | null = null
let statusFrame = 0
const boundMaps = new WeakSet<Element>()

function createControl() {
  const control = document.createElement('aside')
  control.className = 'rain-check'
  control.setAttribute('role', 'status')
  control.append(document.createElement('p'), document.createElement('p'))
  return control
}

function placeControl(control: HTMLElement, map: Element) {
  const top = map.querySelector(MAP_TOP)
  const tabs = top?.querySelector(MAP_TABS) ?? top
  if (!top || !tabs) return

  const mapRect = map.getBoundingClientRect()
  const topRect = top.getBoundingClientRect()
  const tabsRect = tabs.getBoundingClientRect()
  control.style.left = `${tabsRect.left - mapRect.left}px`
  control.style.top = `${topRect.bottom - mapRect.top + 8}px`
}

function renderStatus() {
  if (!status) return

  const map = document.querySelector(MAP_LAYER)
  const top = map?.querySelector(MAP_TOP)
  if (!map || !top) return

  let control = map.querySelector<HTMLElement>(':scope > .rain-check')
  if (!control) {
    document.querySelector('.rain-check')?.remove()
    control = createControl()
    placeControl(control, map)
    map.append(control)
  }

  const [title, meta] = control.querySelectorAll('p')
  if (title && title.textContent !== status.title) title.textContent = status.title
  if (meta && meta.textContent !== status.meta) meta.textContent = status.meta
  placeControl(control, map)

  if (boundMaps.has(map)) return
  boundMaps.add(map)
  const observer = new ResizeObserver(() => scheduleStatus())
  observer.observe(map)
  observer.observe(top)
}

function scheduleStatus() {
  if (statusFrame) return
  statusFrame = requestAnimationFrame(() => {
    statusFrame = 0
    renderStatus()
  })
}

function showStatus(title: string, meta: string) {
  status = { title, meta }
  scheduleStatus()
}

function showReport() {
  if (statusFrame) {
    cancelAnimationFrame(statusFrame)
    statusFrame = 0
  }
  renderStatus()
}

function reloadPage() {
  showReport()
  if (document.visibilityState === 'hidden') {
    location.reload()
    return
  }

  requestAnimationFrame(() => {
    location.reload()
  })
}

function watchStatus() {
  const observer = new MutationObserver(() => {
    const map = document.querySelector(MAP_LAYER)
    if (!map?.querySelector(':scope > .rain-check')) scheduleStatus()
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
}

function scheduleReload() {
  setTimeout(() => {
    reloadPage()
  }, RELOAD_MS)
}

const pointKey = (point: Point) => `${point.lat.toFixed(4)},${point.lon.toFixed(4)}`

function watchLocation(onChange: () => void) {
  window.addEventListener('popstate', onChange)

  const pushState = history.pushState.bind(history)
  const replaceState = history.replaceState.bind(history)

  history.pushState = (...args: Parameters<History['pushState']>) => {
    pushState(...args)
    onChange()
  }
  history.replaceState = (...args: Parameters<History['replaceState']>) => {
    replaceState(...args)
    onChange()
  }
  setInterval(onChange, 1000)
}

function isSamePoint(point: Point) {
  const latest = readPoint(location.search)
  return latest !== null && pointKey(latest) === pointKey(point)
}

function reportRoot(button: Element) {
  return button.closest('[class*="AppMapsControls_bottom"]')
    ?? button.closest('[class*="ReportForm"]')
    ?? button.parentElement
    ?? button
}

function waitForThanks(root: Element) {
  return new Promise<boolean>((resolve) => {
    const ready = () => THANKS.test(root.textContent ?? '')
    if (ready()) {
      resolve(true)
      return
    }

    let timer = 0
    const observer = new MutationObserver(() => {
      if (!ready()) return
      observer.disconnect()
      clearTimeout(timer)
      resolve(true)
    })

    observer.observe(root, { characterData: true, childList: true, subtree: true })
    timer = setTimeout(() => {
      observer.disconnect()
      resolve(ready())
    }, THANKS_MS)
  })
}

function savePin(point: Point) {
  const expiresAt = Date.now() + PIN_TTL_MS
  const payload = JSON.stringify({
    expiresAt,
    location: {
      lat: point.lat,
      lon: point.lon,
      precision: PIN_PRECISION,
      timestampMs: Date.now(),
    },
  })

  try {
    sessionStorage.setItem(MANUAL_LOCATION_KEY, `${payload}; expires=${new Date(expiresAt).toISOString()}`)
  } catch {
    // Приватный режим без storage не должен ронять проверку.
  }
}

function ensurePin(point: Point) {
  savePin(point)

  let ready = ''
  try {
    ready = sessionStorage.getItem(PIN_READY_KEY) ?? ''
    if (ready === pointKey(point)) return false
    sessionStorage.setItem(PIN_READY_KEY, pointKey(point))
  } catch {
    return false
  }

  if (document.readyState === 'loading') return false

  reloadPage()
  return true
}

function pinPosition(point: Point) {
  return {
    coords: {
      accuracy: PIN_PRECISION,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      latitude: point.lat,
      longitude: point.lon,
      speed: null,
    },
    timestamp: Date.now(),
  } as GeolocationPosition
}

function usePinLocation(point: Point) {
  const geo = navigator.geolocation
  const prototype = Object.getPrototypeOf(geo) as Geolocation | null
  const instance = geo.getCurrentPosition
  const original = prototype?.getCurrentPosition
  const answer: Geolocation['getCurrentPosition'] = (success) => {
    success(pinPosition(point))
  }

  if (prototype && original) prototype.getCurrentPosition = answer
  geo.getCurrentPosition = answer

  return () => {
    if (prototype && original) prototype.getCurrentPosition = original
    geo.getCurrentPosition = instance
  }
}

function pointOf(url: string | URL | null | undefined) {
  if (url == null) return null

  try {
    return readPoint(new URL(String(url), location.href).search)
  } catch {
    return null
  }
}

function holdPoint(point: Point) {
  const pushState = history.pushState
  const replaceState = history.replaceState
  const allow = (url: string | URL | null | undefined) => {
    const next = pointOf(url)
    return next === null || pointKey(next) === pointKey(point)
  }

  history.pushState = (state, title, url) => {
    if (!allow(url)) return
    pushState.call(history, state, title, url)
  }
  history.replaceState = (state, title, url) => {
    if (!allow(url)) return
    replaceState.call(history, state, title, url)
  }

  return () => {
    history.pushState = pushState
    history.replaceState = replaceState
  }
}

function usePinReport(point: Point) {
  const native = globalThis.fetch
  const patched: typeof fetch = (input, init) => {
    if (!init || typeof init.body !== 'string' || !init.body.includes('nowcast_gen_time')) {
      return native(input, init)
    }

    const body = init.body
      .replace(/"lat":\s*-?\d+(?:\.\d+)?/g, `"lat":${point.lat}`)
      .replace(/"lon":\s*-?\d+(?:\.\d+)?/g, `"lon":${point.lon}`)
      .replace(/"precision":\s*-?\d+(?:\.\d+)?/g, `"precision":${PIN_PRECISION}`)

    return native(input, { ...init, body })
  }

  globalThis.fetch = patched
  return () => {
    globalThis.fetch = native
  }
}

async function pressAnswer(point: Point, button: HTMLButtonElement) {
  const root = reportRoot(button)
  savePin(point)
  const restoreLocation = usePinLocation(point)
  const restoreHistory = holdPoint(point)
  const restoreReport = usePinReport(point)

  try {
    button.click()
    return await waitForThanks(root)
  } finally {
    restoreLocation()
    restoreHistory()
    restoreReport()
  }
}

async function checkPoint(point: Point) {
  try {
    const { raining, step } = await loadRainAtPoint(point, document.documentElement.innerHTML, Date.now())
    if (!isSamePoint(point)) return

    const title = raining ? 'Осадки' : 'Нет осадков'
    const answer = raining ? 'Да' : 'Нет'
    const meta = (note: string) => `${step.displayTime} · ${answer} · ${note}`
    const alreadyAnswered = wasAnswered(step.time, point)

    showStatus(title, meta(alreadyAnswered ? 'уже отправлено' : 'по карте'))
    if (alreadyAnswered) return

    const widget = findReportButtons() ?? await waitForWidget()
    if (!isSamePoint(point)) return
    if (!widget) {
      showStatus(title, meta('кнопки нет'))
      return
    }

    await new Promise(resolve => setTimeout(resolve, 100))
    if (!isSamePoint(point)) return
    const fresh = findReportButtons() ?? widget
    const sent = await pressAnswer(point, fresh[raining ? 'yes' : 'no'])
    if (!isSamePoint(point)) return
    if (!sent) {
      showStatus(title, meta('отправка не прошла'))
      return
    }

    rememberAnswer(step.time, point)
    showStatus(title, meta('отправлено'))
  } catch (error) {
    if (!isSamePoint(point)) return
    const message = error instanceof Error ? error.message : 'Не удалось прочитать ячейку карты'
    showStatus('Не удалось проверить', message)
  }
}

function followPoint() {
  let checking = false
  let queued = false
  let seenKey = ''

  const run = async () => {
    if (checking) {
      queued = true
      return
    }

    checking = true
    try {
      do {
        queued = false
        const point = readPoint(location.search)
        if (!point) {
          seenKey = ''
          showStatus('Не удалось проверить', 'В адресе нет координат пина')
          continue
        }

        if (ensurePin(point)) return

        const key = pointKey(point)
        if (key === seenKey) continue

        seenKey = key
        await checkPoint(point)
      } while (queued)
    } finally {
      checking = false
      if (queued) void run()
    }
  }

  return run
}

async function run() {
  if (!isNowcastPage() || !claimRun()) return

  scheduleReload()
  watchStatus()
  const follow = followPoint()
  watchLocation(() => {
    void follow()
  })
  await follow()
}

await run()
