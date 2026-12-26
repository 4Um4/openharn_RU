/**
 * Команда /переезд (плюс латинский алиас /moveon) — «сжать и переехать».
 *
 * Зачем: компакция dsh сжимает только журнал интерфейса, а платит Мастер за
 * фактический контекст движка (opencode). Настоящая экономия — переезд в новый
 * чат с выжимкой. Команда делает три шага одним нажатием:
 *   1) compactNow — бесплатная суммаризация (glm-5.3-flash:free; картинки
 *      вычищены серверным RU-патчем compaction-text-only);
 *   2) текст саммари (патч write-summary-file кладёт его в
 *      ~\.openharn\last-compaction-summary.txt) — в буфер обмена Windows;
 *   3) создаётся новый чат (sessionController.create).
 * Мастеру остаётся кликнуть новый чат и вставить саммари (Ctrl+V).
 *
 * Отказоустойчивость: любая ошибка шага — понятное сообщение, без падения.
 */
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = 'command-moveon';
const inject = ['commands', 'compaction'];

/** Саммари последней компакции из файла (пишет патч write-summary-file). */
function readLastSummary() {
  try {
    const f = path.join(os.homedir(), '.openharn', 'last-compaction-summary.txt');
    if (!fs.existsSync(f)) return '';
    const t = fs.readFileSync(f, 'utf8');
    return t && t.trim().length > 0 ? t : '';
  } catch (e) {
    return '';
  }
}

/** Текст в буфер обмена Windows (clip.exe читает stdin). */
function toClipboard(text) {
  return new Promise((resolve) => {
    try {
      const child = spawn('cmd.exe', ['/d', '/s', '/c', 'clip'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('close', () => resolve(true));
      child.on('error', () => resolve(false));
      child.stdin.end(text, 'utf16le');
    } catch (e) {
      resolve(false);
    }
  });
}

async function moveon(ctx, invocation) {
  if (invocation.signal && invocation.signal.aborted) {
    return { kind: 'error', text: 'Переезд отменён.' };
  }
  // 1. Сжатие журнала (бесплатная суммаризация; text-only патч убирает картинки).
  let compacted = 0;
  try {
    const r = await ctx.compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId);
    if (r === null) {
      return { kind: 'error', text: 'Сжимать пока нечего — в этом чате мало истории.' };
    }
    compacted = r.shadowedSeqs ? r.shadowedSeqs.length : 0;
  } catch (e) {
    const t = e && e.message ? e.message : String(e);
    return { kind: 'error', text: 'Сжатие не удалось: ' + t.slice(0, 180) };
  }
  // 2. Саммари в буфер обмена.
  const summary = readLastSummary();
  if (summary.length === 0) {
    return { kind: 'error', text: 'Саммари не найдено в ~\\.openharn\\last-compaction-summary.txt — переезд отменён.' };
  }
  const copied = await toClipboard(summary);
  // 3. Новый чат.
  let newId = '';
  try {
    const created = await (ctx.get('sessionController') || ctx.get('sessions')).create({});
    newId = created && created.sessionId ? String(created.sessionId) : '';
  } catch (e) {
    // не критично: саммари уже в буфере, чат можно создать вручную
  }
  const parts = [];
  parts.push('Сжато: ' + compacted + ' записей истории.');
  parts.push(copied
    ? 'Саммари (' + Math.round(summary.length / 1000) + 'K символов) — в буфере обмена.'
    : 'Саммари сохранено в ~\\.openharn\\last-compaction-summary.txt (буфер занять не удалось).');
  parts.push(newId
    ? 'Новый чат создан (' + newId.slice(0, 18) + '…): открой его в списке и вставь саммари (Ctrl+V), затем продолжай работу.'
    : 'Новый чат не создался автоматически — создай вручную и вставь саммари (Ctrl+V).');
  return { kind: 'success', text: parts.join(' ') };
}

export function apply(ctx) {
  const handler = (invocation) => moveon(ctx, invocation);
  const def = (n) => ({
    definitionId: CommandDefinitionId('openharn-command-moveon'),
    name: n,
    description: 'Сжать контекст (бесплатно) и переехать: саммари уйдёт в буфер, создастся новый чат',
    handler,
  });
  const regLog = (m) => { try { fs.appendFileSync(path.join(os.homedir(), '.openharn', 'command-moveon.log'), new Date().toISOString() + ' ' + m + String.fromCharCode(10)); } catch (e) {} };
  try { ctx.commands.register(def('moveon')); regLog('registered moveon'); }
  catch (e) { regLog('register FAIL: ' + (e && e.message ? e.message : String(e))); }
}

export { name, inject };
