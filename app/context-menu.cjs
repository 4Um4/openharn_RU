/**
 * Контекстное меню правого клика для окна OpenHarn (plugin shell).
 *
 * Назначение: Electron не показывает никакого меню по правому клику сам.
 * Этот модуль строит его: подсказки проверки орфографии Chromium (клик по
 * подсказке заменяет слово), «Добавить в словарь», буфер обмена (вырезать/
 * копировать/вставить/выделить всё), копирование картинок.
 *
 * Подключение (в main.cjs): attachContextMenu(win) после создания окна.
 * Правый клик там, где пунктов нет (например, на сообщении без выделения),
 * меню не открывает и не мешает меню самого веб-интерфейса.
 *
 * Основные сущности: attachContextMenu (подписка webContents context-menu).
 */
const { Menu } = require("electron")

function attachContextMenu(win) {
  const wc = win.webContents
  wc.on("context-menu", (_event, params) => {
    const items = []

    // Подсказки орфографии: клик заменяет слово с ошибкой на подсказку.
    if (params.misspelledWord && params.dictionarySuggestions.length > 0) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 6)) {
        items.push({ label: suggestion, click: () => wc.replaceMisspelling(suggestion) })
      }
      items.push({ type: "separator" })
      items.push({
        label: `Добавить в словарь: «${params.misspelledWord}»`,
        click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      })
      items.push({ type: "separator" })
    }

    // Буфер обмена в полях ввода.
    if (params.isEditable) {
      items.push({ role: "cut", label: "Вырезать" })
      items.push({ role: "copy", label: "Копировать" })
      items.push({ role: "paste", label: "Вставить" })
      items.push({ role: "selectAll", label: "Выделить всё" })
    } else if (params.selectionText && params.selectionText.length > 0) {
      items.push({ role: "copy", label: "Копировать" })
    } else if (params.mediaType === "image") {
      items.push({ label: "Копировать картинку", click: () => wc.copyImageAt(params.x, params.y) })
    }

    // Меню пусто — ничего не всплываем (работает контекстное меню самого UI).
    if (items.length === 0) return
    Menu.buildFromTemplate(items).popup({ window: win, x: params.x, y: params.y })
  })
}

module.exports = { attachContextMenu }
