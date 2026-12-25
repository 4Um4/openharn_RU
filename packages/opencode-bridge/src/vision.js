/**
 * «Глаз» моста OpenHarn: описание приложенных картинок текстом — БЕСПЛАТНО.
 *
 * path: packages/opencode-bridge/src/vision.js
 * Назначение: основная модель пользователя не принимает изображения, а движок
 * получает промпт только текстом. Этот модуль превращает image-блок сообщения
 * DSH в текстовое описание через бесплатную vision-модель пула OpenCode ещё ДО
 * отправки промпта — основная модель получает готовое «зрение» без расходов.
 * Как: байты картинки из хранилища вложений DSH -> временный файл ->
 * `opencode run --model <глаз> --file <картинка> "<промпт>"` -> stdout.
 * Движок сам ходит в шлюз бесплатного пула со своей авторизацией; данные
 * общие с рабочим движком (XDG_DATA_HOME=~/.openharn/opencode-data).
 *
 * Основные сущности: describeOf (сообщение -> текст промпта), describeImage
 * (одна картинка -> описание, кэш по attachmentId), imagePathOf (кэш файлов),
 * eyeFileConfig (настройки из ~/.openharn/eye-config.json, TTL 2с).
 *
 * Отличие от версии 21.12.2026 (bak-20261221-185237): отказ/ошибка ОДНОЙ
 * модели не убивает цепочку (try/catch вокруг каждого запуска);
 * «самовосстановление пресетов» убрано: фоновая перезапись файлов приложения
 * дестабилизировала OpenHarn и сюда больше не возвращается.
 * Отличие от версии 21.12.2026 19:28 (bak в ~/.openharn/backups): конвертация
 * ICO->PNG в imagePathOf (кадры внутри контейнера уже PNG — бесплатно) и
 * обратная сборка PNG->ICO (pngToIcoBytes); формат .bmp/.avif в EXTENSIONS;
 * конвертация отключается флагом convertIco (настройки глаза/eye-config.json).
 */
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Цепочка бесплатных «глаз» по умолчанию: отказ (фильтр, пустой ответ, ошибка) — следующая.
 *  VL-модель первой: пул периодически меняет бэкенды текстовых моделей, и они
 *  перестают принимать картинки (случай 26.12.2026: hy4-flash «не поддерживаю изображения»). */
const DEFAULT_EYE_MODELS = [
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/hy4-flash-free",
  "opencode/mimo-v2.6-flash-free",
]

/** Пометки отказа (фильтр провайдера/модели). Дополняется осторожно: false-positive отправляет рабочий ответ в цепочку зря. */
const REFUSAL_MARKER =
  /haven'?t learned|Извините|не буду|R18|cannot provide|cannot assist|can'?t assist|can'?t help with|blocked|не поддерживает(е)? ввод изображени|не поддерживаю изображени|does not support image|cannot process image|cannot view image|unable to (view|process) image/i

const DEFAULT_VISION_PROMPT =
  "Опиши это изображение максимально подробно и точно на русском языке: " +
  "что изображено, объекты и люди, весь текст и числа дословно, цвета, " +
  "композиция и важные детали. Твоё описание получит другая языковая модель " +
  "как единственное «зрение» вместо картинки — ничего не выдумывай и не пропускай важного."

/** Расширения картинок по mediaType (для временных файлов CLI). */
const EXTENSIONS = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  // ICO-контейнеры: без конвертации честный путь .ico (провайдер его отвергнет —
  // в промпт уйдёт пометка), с конвертацией imagePathOf заменяет на .png.
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/x-ico": ".ico",
}

/** PNG-сигнатура (89 50 4E 47 0D 0A 1A 0A) — отличает PNG-кадр от BMP-кадра. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Медиа-типы, под которыми DSH отдаёт ICO-контейнеры. */
export const ICO_MEDIA_TYPES = new Set([
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/x-ico",
  "image/ico",
])

/**
 * ICO -> PNG: контейнер разбирается (6-байтовый заголовок + каталог по 16 байт
 * на запись), крупнейший PNG-кадр вырезается БЕЗ перекодирования — кадры внутри
 * контейнера уже PNG, поэтому конвертация бесплатна. BMP-кадры и контейнер без
 * PNG-кадра не перекодируются (энкодер в мост не тащим): ошибка уходит наверх,
 * describeOf превращает её в честную пометку в промпте.
 */
export function icoToPngBytes(buf) {
  if (buf.length < 6 + 16) throw new Error("ICO-контейнер короче заголовка")
  if (buf.readUInt16LE(2) !== 1) throw new Error("это не ICO-контейнер (type != 1)")
  const count = buf.readUInt16LE(4)
  if (count === 0) throw new Error("ICO-контейнер без кадров")
  if (6 + 16 * count > buf.length) throw new Error("каталог ICO обрезан")
  let best = -1
  let bestArea = 0
  for (let i = 0; i < count; i++) {
    const o = 6 + 16 * i
    const size = buf.readUInt32LE(o + 8)
    const off = buf.readUInt32LE(o + 12)
    // 0 в байте размера означает 256 (кадры 256×256 и крупнее).
    const w = buf[o] === 0 ? 256 : buf[o]
    const h = buf[o + 1] === 0 ? 256 : buf[o + 1]
    const isPng = off + 8 <= buf.length && buf.subarray(off, off + 8).equals(PNG_SIGNATURE)
    if (!isPng || size === 0 || off + size > buf.length) continue
    if (w * h > bestArea) {
      bestArea = w * h
      best = i
    }
  }
  if (best < 0) throw new Error("в ICO нет PNG-кадра (BMP-кадры не конвертируются)")
  const o = 6 + 16 * best
  const off = buf.readUInt32LE(o + 12)
  return buf.subarray(off, off + buf.readUInt32LE(o + 8))
}

/**
 * PNG -> ICO (обратное направление конвертера, по запросу владельца): PNG
 * заворачивается в однослойный ICO-контейнер без перекодирования. Потребитель —
 * исходящий путь моста (выдача картинок наружу); описательный путь его не зовёт.
 */
export function pngToIcoBytes(png) {
  if (png.length < 26 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("это не PNG")
  // Ширина/высота из IHDR (офсеты 16/20, старший байт — младший). Байты размеров
  // ICO держат только 1..255 (0 = 256): большие PNG честно не заворачиваются.
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width > 256 || height > 256) {
    throw new Error(`PNG ${width}×${height} не заворачивается: байты размеров ICO держат только 1..256`)
  }
  const head = Buffer.alloc(6 + 16)
  head.writeUInt16LE(0, 0) // reserved
  head.writeUInt16LE(1, 2) // type: ICO
  head.writeUInt16LE(1, 4) // один кадр
  const o = 6
  head.writeUInt8(width === 256 ? 0 : width, o)
  head.writeUInt8(height === 256 ? 0 : height, o + 1)
  head.writeUInt8(0, o + 2) // цветов в палитре: не используется у PNG-кадра
  head.writeUInt8(0, o + 3) // reserved
  head.writeUInt16LE(1, o + 4) // planes
  head.writeUInt16LE(32, o + 6) // bpp
  head.writeUInt32LE(png.length, o + 8)
  head.writeUInt32LE(22, o + 12) // кадр сразу за каталогом
  return Buffer.concat([head, png])
}

/** Путь к настройкам «глаза» (редактируются вручную; плагин openharn-eye приоритетнее). */
function eyeConfigPath() {
  return path.join(os.homedir(), ".openharn", "eye-config.json")
}

/** Настройки из eye-config.json, TTL 2с (читаются живьём, устойчивы к битому JSON). */
export function eyeFileConfig() {
  const file = eyeConfigPath()
  const now = Date.now()
  if (eyeFileConfig.cache && now - eyeFileConfig.cache.at < 2000) {
    return eyeFileConfig.cache.value
  }
  let value = null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (parsed && typeof parsed === "object") value = parsed
  } catch {
    // Нет файла или битый JSON — работаем на встроенных дефолтах.
  }
  eyeFileConfig.cache = { at: now, value }
  return value
}

/** Папка-кэш картинок для «глаза»: одна картинка = один файл по attachmentId. */
function eyeDir() {
  const dir = path.join(os.tmpdir(), "openharn-eye")
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Имя файла по attachmentId: у DSH id несёт префикс схемы («sha256:…»),
 * а двоеточие в имени файла на Windows запрещено — префикс снимается,
 * прочие не-файловые символы заменяются.
 */
function attachmentFileName(ref, ext) {
  const rawId = String(ref?.attachmentId ?? "")
  if (rawId.length === 0) throw new Error("у image-блока нет attachmentId")
  const id = rawId.replace(/^[a-zA-Z0-9]+:/, "").replace(/[^a-zA-Z0-9._-]/g, "-")
  return `${id}${ext}`
}

/**
 * Путь кэшированной картинки; пишет файл один раз на attachmentId.
 * ICO-контейнер конвертируется в PNG (кадры внутри уже PNG — бесплатно, без
 * перекодирования); отключается флагом convertIco (настройки глаза).
 */
function imagePathOf(ref, data, cfg) {
  let bytes = data
  let ext = EXTENSIONS[ref?.mediaType] ?? ".png"
  if (ICO_MEDIA_TYPES.has(String(ref?.mediaType ?? "").toLowerCase()) && cfg?.convertIco !== false) {
    bytes = icoToPngBytes(bytes)
    ext = ".png"
  }
  const file = path.join(eyeDir(), attachmentFileName(ref, ext))
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes)
  return file
}

/** Описать картинку CLI-движком: opencode run --model <глаз> --file <картинка>. */
function eyeRun(engine, eyeModel, imagePath, prompt, timeoutMs, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(engine, ["run", "--model", eyeModel, "--file", imagePath, prompt], {
      env: {
        ...process.env,
        XDG_DATA_HOME: path.join(os.homedir(), ".openharn", "opencode-data"),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let out = ""
    let err = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { out += chunk })
    child.stderr.on("data", (chunk) => { err += chunk })
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      reject(new Error(`«глаз» не ответил за ${Math.round(timeoutMs / 1000)}с`))
    }, timeoutMs)
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("exit", (code) => {
      clearTimeout(timer)
      const answer = out.trim()
      if (code === 0 && answer.length > 0) {
        resolve(answer)
        return
      }
      // Логи CLI идут в stderr; причиной делимся в лог приложения.
      const tail = err.split("\n").filter((line) => /error|limit|429|400/i.test(line)).slice(-3).join(" | ")
      log?.warn?.(`«глаз» завершился с кодом ${code}: ${tail.slice(0, 300)}`)
      reject(new Error(`«глаз» завершился с кодом ${code}${answer.length > 0 ? `, stdout: ${answer.slice(0, 120)}` : ""}`))
    })
  })
}

/**
 * Описать одну картинку ЦЕПОЧКОЙ «глаз»: бесплатные модели пробуются по
 * порядку; отказ (фильтр провайдера на R18-контент), ошибка запуска или
 * пустой ответ — следующая модель. Кэш по attachmentId: та же картинка
 * описывается один раз. Все отказали — бросаем ошибку с последней причиной
 * (describeOf превратит её в честную пометку в промпте и запись в errors.log).
 * Приоритет настроек: сервис openharnEye (плагин) -> eye-config.json -> дефолты.
 */
export async function describeImage(ref, baseCtx, log, config) {
  const attachmentId = String(ref?.attachmentId ?? "")
  if (attachmentId.length === 0) throw new Error("у image-блока нет attachmentId")
  const inflight = describeImage.cache?.get(attachmentId)
  if (inflight !== undefined) return inflight
  const job = (async () => {
    // Свободный путь реестра: ctx.<name> охраняется inject-декларацией плагина,
    // а ctx.get(name) — нет (мост так же достаёт sessionPersistence при resume).
    const attachments = baseCtx?.get?.("attachments")
    if (attachments === undefined) throw new Error("сервис вложений не смонтирован")
    const eye = baseCtx?.get?.("openharnEye")
    const fileCfg = eyeFileConfig() ?? {}
    // Слияние по полям: поля плагина сильнее файла, файл сильнее дефолтов.
    const cfg = { ...fileCfg, ...(eye?.config ?? {}) }
    if (cfg.enabled === false) throw new Error("«глаз» выключен в настройках openharn-eye")
    const { data } = await attachments.readImage(ref)
    const imagePath = imagePathOf(ref, data, cfg)
    const engine = config?.command || process.env.OPENCODE_COMMAND || "opencode"
    const eyeModels = Array.isArray(cfg.models) && cfg.models.length > 0
      ? cfg.models
      : (typeof cfg.model === "string" && cfg.model.length > 0
          ? [cfg.model]
          : (Array.isArray(config?.visionModels) && config.visionModels.length > 0
              ? config.visionModels
              : DEFAULT_EYE_MODELS))
    const ownPrompt = typeof cfg.prompt === "string" ? cfg.prompt.trim() : ""
    const prompt = ownPrompt.length > 0 ? ownPrompt : (config?.visionPrompt || DEFAULT_VISION_PROMPT)
    const timeoutMs = Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs >= 10_000
      ? cfg.timeoutMs
      : (Number.isFinite(config?.visionTimeoutMs) ? config.visionTimeoutMs : 180_000)
    // Цепочка: отказ/ошибка одной модели — следующая; успех — возврат.
    let attempts = 0
    let lastFailure = null
    for (const eyeModel of eyeModels) {
      attempts += 1
      let answer = ""
      try {
        answer = await eyeRun(engine, eyeModel, imagePath, prompt, timeoutMs, log)
      } catch (error) {
        lastFailure = error
        log?.info?.(`«глаз» ${eyeModel} недоступен: ${error?.message ?? error} — пробую следующую`)
        continue
      }
      if (!REFUSAL_MARKER.test(answer)) return answer
      lastFailure = new Error(`«глаз» ${eyeModel} отказался: ${answer.slice(0, 120)}`)
      log?.info?.(`«глаз» ${eyeModel} отказался (фильтр провайдера) — пробую следующую`)
    }
    throw lastFailure ?? new Error(`ни одна из ${attempts} моделей-«глаз» не ответила`)
  })()
  describeImage.cache ??= new Map()
  describeImage.cache.set(attachmentId, job)
  job.catch(() => {
    describeImage.cache.delete(attachmentId)
  })
  if (describeImage.cache.size > 200) {
    const oldest = describeImage.cache.keys().next().value
    if (oldest !== undefined) describeImage.cache.delete(oldest)
  }
  return job
}

/**
 * Развернуть сообщение DSH в текст промпта: картинки заменяются описаниями
 * «глаза», файлы — плейсхолдером с именем. Никогда не бросает: при сбое
 * описания в промпт уходит пометка, turn продолжается. Причина отказа
 * дублируется в файл-журнал (%TEMP%\openharn-eye\errors.log) — stdout DSH
 * недоступен для чтения после запуска.
 */
export async function describeOf(message, baseCtx, log, config) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === "text") {
      parts.push(block.text)
    } else if (block?.type === "image") {
      const ref = block.attachment
      const label = `Изображение${ref?.name ? ` «${ref.name}»` : ""}${Number.isFinite(ref?.width) ? ` (${ref.width}×${ref.height})` : ""}`
      try {
        const description = await describeImage(ref, baseCtx, log, config)
        parts.push(`[${label}]\n${description}`)
        log?.info?.(`картинка описана для промпта (${String(ref?.attachmentId ?? "?").slice(0, 12)}, ${description.length} симв.)`)
      } catch (error) {
        const reason = error?.message ?? String(error)
        log?.warn?.(`описание картинки не удалось (${label}): ${reason}`)
        try {
          fs.appendFileSync(
            path.join(eyeDir(), "errors.log"),
            `${new Date().toISOString()} ${label}: ${reason}\n`,
          )
        } catch { /* журнал не критичен */ }
        parts.push(`[${label}] — картинку описать не удалось (${reason.slice(0, 160)}), но она приложена к сообщению.`)
      }
    } else if (block?.type === "file") {
      parts.push(`[file attachment: ${block.attachment?.name ?? ""}]`)
    }
  }
  return parts.join("\n").trim()
}
