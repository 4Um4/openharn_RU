/**
 * Серверная часть плагина openharn-eye («глаз» OpenHarn) — v3 (финал).
 *
 * Назначение: объявить Config (форма на странице «Плагины» пишет через неё —
 * штатный configForms путь). Сервисов и Remote здесь нет: мост (vision.js)
 * читает cordis.patch.yml напрямую и самовосстанавливает вставки из копий.
 *
 * Основные сущности: Config (схема-заглушка формы).
 */
import z from '@deepseek-ai/schemastery'

export const name = 'openharn-eye'

/** Серверных зависимостей не требуется. */
export const inject = []

/**
 * Схема формы: поля сверяются с eye-config.json (читает мост) — здесь только
 * перечень, чтобы форма на странице плагина открылась.
 */
export const Config = z.object({
  enabled: z.boolean(),
  model: z.string(),
  models: z.array(z.string()),
  prompt: z.string(),
  timeoutMs: z.number(),
  // Конвертация .ico -> .png в мосту (кадры внутри контейнера уже PNG).
  convertIco: z.boolean(),
  // Миниатюры прикреплённых картинок в чате (клиентская часть глаза).
  showThumbnails: z.boolean(),
})

/** Монтирование сервиса не требуется: мост читает файл живьём. */
export function apply() {}
