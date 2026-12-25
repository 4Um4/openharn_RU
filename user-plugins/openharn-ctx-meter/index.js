/**
 * Серверная часть плагина openharn-ctx-meter.
 *
 * Назначение:
 *  1) запустить сборщик токенов (collector.py, вечный цикл с шагом 5с);
 *  2) доставлять клиентский бандл ./client.js браузеру (через dsh.client);
 *  3) наблюдать за клиентскими бандлами: при изменении файлов сообщить
 *     реестру клиентских модулей (clientModules.rebuilt) — ревизии
 *     пересобираются, и перезагрузка страницы (F5) отдаёт свежий код БЕЗ
 *     перезапуска сервера (перезапуск прерывал бы работающих агентов).
 *
 * Сборщик: читает ~/.openharn/opencode-sessions.json (мэппинг DSH-чат ↔
 * движковая сессия), из движковой SQLite берёт последний успешный
 * assistant-ход каждой сессии (tokens.input + tokens.cache.read = фактический
 * размер контекста запроса) и пишет ~/.openharn/ctx-tokens.json.
 *
 * Клиент (client.js) читает этот файл через маршрут api/file и рисует шкалу.
 */

export const name = 'openharn-ctx-meter';

/** Серверных сервисов не требуется: clientModules резолвим лениво. */
export const inject = [];

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

let child = null;
/** Активные fs.watch-наблюдатели. */
const watchers = [];
let debounce = null;

/** Пакеты, чьи клиентские бандлы перечитываются при изменении файлов. */
const WATCHED_PACKAGES = [
  'openharn-ctx-meter',
  '@deepseek-ai/dsh-client-ui-conversation', // RU-патч draft-stay (вложения)
];

/**
 * Сообщить реестру клиентских модулей о перечитывании бандлов. Сервис
 * резолвим лениво: к моменту правки файлов он гарантированно поднят.
 */
function reloadClientBundles(ctx) {
  try {
    const registry = ctx.get('clientModules');
    if (registry === undefined || registry === null || typeof registry.rebuilt !== 'function') return;
    for (const id of WATCHED_PACKAGES) {
      try { registry.rebuilt(id); } catch (e) { /* нет такого пакета — пропускаем */ }
    }
    try { ctx.logger('openharn-ctx-meter').info('клиентские бандлы перечитаны (rebuilt)'); } catch (e) {}
  } catch (e) { /* сервис недоступен — обновление бандлов только рестартом сервера */ }
}

/** Наблюдать за каталогом файла client.js с дебаунсом. */
function watchClientDir(ctx, clientPath) {
  try {
    const dir = path.dirname(clientPath);
    const w = fs.watch(dir, (event, fileName) => {
      if (fileName === undefined || !fileName.endsWith('client.js')) return;
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        reloadClientBundles(ctx);
      }, 500);
    });
    watchers.push(w);
  } catch (e) { /* каталога нет — пропускаем наблюдение */ }
}

export function apply(ctx) {
  try {
    const pluginDir = path.join(os.homedir(), '.openharn', 'plugins', 'openharn-ctx-meter');
    const py = path.join(pluginDir, 'collector.py');
    if (!fs.existsSync(py)) return;
    // Перезапуск при неудачном прежнем экземпляре не нужен: цикл сам устойчив,
    // а зависший сборщик безвреден (только пишет один JSON-файл).
    if (child !== null) return;
    child = spawn('python', ['-X', 'utf8', py], { stdio: 'ignore', windowsHide: true });
    child.on('exit', () => { child = null; });

    // Наблюдение: свой клиентский бандл + патченный клиентский модуль conversation.
    const convClient = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenHarn',
      'resources', 'app', 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js');
    watchClientDir(ctx, path.join(pluginDir, 'client.js'));
    if (fs.existsSync(convClient)) watchClientDir(ctx, convClient);
  } catch (e) {
    // Плагин не должен ломать приложение даже при полном сбое.
  }
}

export function dispose() {
  if (child !== null) {
    try { child.kill(); } catch (e) { /* ignore */ }
    child = null;
  }
  for (const w of watchers) {
    try { w.close(); } catch (e) { /* ignore */ }
  }
  watchers.length = 0;
  if (debounce !== null) {
    clearTimeout(debounce);
    debounce = null;
  }
}
