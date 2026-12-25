/**
 * Серверная часть плагина openharn-ctx-meter.
 *
 * Назначение: запустить сборщик токенов (collector.py, вечный цикл с шагом 5с)
 * и обеспечить доставку клиентского бандла ./client.js браузеру.
 *
 * Сборщик: читает ~/.openharn/opencode-sessions.json (мэппинг DSH-чат ↔ движковая
 * сессия), из движковой SQLite берёт последний успешный assistant-ход каждой
 * сессии (tokens.input + tokens.cache.read = фактический размер контекста
 * запроса) и пишет ~/.openharn/ctx-tokens.json.
 *
 * Клиент (client.js) читает этот файл через маршрут api/file и рисует шкалу.
 */

export const name = 'openharn-ctx-meter';

/** Серверных сервисов не требуется. */
export const inject = [];

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

let child = null;

export function apply() {
  try {
    const pluginDir = path.join(os.homedir(), '.openharn', 'plugins', 'openharn-ctx-meter');
    const py = path.join(pluginDir, 'collector.py');
    if (!fs.existsSync(py)) return;
    // Перезапуск при неудачном прежнем экземпляре не нужен: цикл сам устойчив,
    // а зависший сборщик безвреден (только пишет один JSON-файл).
    if (child !== null) return;
    child = spawn('python', ['-X', 'utf8', py], { stdio: 'ignore', windowsHide: true });
    child.on('exit', () => { child = null; });
  } catch (e) {
    // Плагин не должен ломать приложение даже при полном сбое.
  }
}

export function dispose() {
  if (child !== null) {
    try { child.kill(); } catch (e) { /* ignore */ }
    child = null;
  }
}
