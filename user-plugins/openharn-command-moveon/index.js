/**
 * Команда /moveon — «сжать и переехать» (v3, полная автоматизация).
 *
 * Зачем: компакция dsh сжимает только журнал интерфейса, а платит Мастер за
 * фактический контекст движка (opencode). Экономия — переезд в новый чат с
 * выжимкой. Команда делает одним нажатием:
 *   1) compactNow — бесплатная суммаризация (glm-5.3-flash:free; картинки
 *      вычищены серверным RU-патчем compaction-text-only);
 *   2) текст саммари — в буфер обмена Windows. Источники по убыванию:
 *      свежий файл саммари (RU-патчи write-summary-file / write-summary-cascade)
 *      → последний checkpoint (событие compaction/summary) из журнала сессии —
 *      это спасает чаты, уже сжатые ранее, и чаты с упавшей суммаризацией;
 *   3) новый чат создаётся В ТОМ ЖЕ workspace (create({ workspaceId }));
 *      грабля v1: create({}) брал cwd каталога установки — сессия попадала в
 *      незарегистрированный workspace;
 *   4) rename нового чата в «Сжатый: <старое название>»;
 *   5) саммари отправляется в новый чат ПЕРВЫМ СООБЩЕНИЕМ (sessionController
 *      .prompt → agent.followup → ход агента → мост создаёт opencode-сессию
 *      движка). Урок v2 (живой случай 19:11): пустая dsh-сессия без opencode-
 *      пары в списке чатов UI НЕ ПОКАЗЫВАЕТСЯ — чат виден только после первого
 *      хода. Поэтому вставка саммари — не опция, а обязательный шаг.
 *
 * Отказоустойчивость: любая ошибка шага — понятное сообщение, без падения хода.
 * ВАЖНО для Мастера: пока команда работает (каскад может идти минуты), не
 * переключать чат — уход из чата абортирует команду («This operation was
 * aborted», тост не показывается).
 */
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = 'command-moveon';
const inject = ['commands', 'compaction'];

/** Саммари последней компакции из файла (пишут RU-патчи write-summary-*). */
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

/** Текст последнего checkpoint'а (событие compaction/summary) из журнала сессии. */
function lastCheckpointSummary(session) {
  try {
    const log = session && Array.isArray(session.log) ? session.log : null;
    if (!log) return '';
    for (let i = log.length - 1; i >= 0; i--) {
      const ev = log[i];
      if (!ev || ev.type !== 'compaction/summary') continue;
      const blocks = (ev.data || {}).summary;
      if (!Array.isArray(blocks)) continue;
      const text = blocks
        .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
        .filter((t) => t.trim().length > 0)
        .join('\n\n');
      if (text.trim().length > 0) return text;
    }
  } catch (e) {
    // журнал недоступен — считаем checkpoint ненайденным
  }
  return '';
}

/** Текущее название чата (последнее событие session/title) — для имени нового. */
function currentTitle(session) {
  try {
    const log = session && Array.isArray(session.log) ? session.log : null;
    if (!log) return '';
    for (let i = log.length - 1; i >= 0; i--) {
      const ev = log[i];
      if (!ev || ev.type !== 'session/title') continue;
      const t = (ev.data || {}).title;
      return typeof t === 'string' ? t : '';
    }
  } catch (e) {}
  return '';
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

/*RU: moveon-status-flag 29.12.2026: видимый ход команды — сервер пишет флаг,
 клиентский виджет ctx-meter показывает плашку. Журнал чата не трогаем
 (урок 27–28.12: assistant/message вне шага агента портит журнал). */
function writeStatus(phase, detail) {
  try {
    const d = path.join(os.homedir(), '.openharn');
    fs.mkdirSync(d, { recursive: true });
    const now = Date.now();
    const f = path.join(d, 'moveon-status.json');
    let startedAt = now;
    try { startedAt = (JSON.parse(fs.readFileSync(f, 'utf8')) || {}).startedAt || now; } catch (e) {}
    if (phase === 'compact') startedAt = now;
    fs.writeFileSync(f, JSON.stringify({ phase, detail: detail || '', startedAt, updatedAt: now }), 'utf8');
  } catch (e) { /* статус не критичен */ }
}

/*RU: auto-moveon 31.12.2026: авто-компакция на пороге (по примеру auto-compact
 у ChatGPT/Codex и авто-/compact у Claude Code): moveon сам проверяет
 фактический платимый контекст (ctx-tokens.json от ctx-meter) и запускает
 переезд, когда ход спокоен. Предохранители от зацикливания:
  - только dsh-ключи сессий (session-*, не движковые ses_*);
  - ход должен быть не running;
  - персистентный done-файл: переезжавшая сессия больше не сжимается сама
    (её контекст после переезда не уменьшается — иначе вечный конвейер чатов);
  - ручной /moveon не ограничен ничем. */
const AUTO_THRESHOLD = 340000
const AUTO_CHECK_MS = 15000
let autoTimer = null
let autoRunning = false
const AUTO_DONE_FILE = () => path.join(os.homedir(), '.openharn', 'auto-moveon-done.json')

function readJsonSafe(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return null }
}

function autoDoneLoad() {
  const d = readJsonSafe(AUTO_DONE_FILE())
  return d && typeof d === 'object' && d.sessions ? d.sessions : {}
}

function autoDoneMark(sessionId, result) {
  try {
    const d = readJsonSafe(AUTO_DONE_FILE()) || { sessions: {} }
    if (!d.sessions || typeof d.sessions !== 'object') d.sessions = {}
    d.sessions[sessionId] = { at: Date.now(), result: result || 'success' }
    fs.writeFileSync(AUTO_DONE_FILE(), JSON.stringify(d), 'utf8')
  } catch (e) { /* не критично */ }
}

async function maybeAutoMoveon(ctx) {
  if (autoRunning) return
  const data = readJsonSafe(path.join(os.homedir(), '.openharn', 'ctx-tokens.json'))
  const sessions = data && data.sessions
  if (!sessions) return
  const done = autoDoneLoad()
  let agents = null
  try { agents = ctx.get('agents') } catch (e) {}
  for (const [sid, s] of Object.entries(sessions)) {
    if (!sid.startsWith('session-')) continue           // движковые ses_* — дубли тех же чатов
    if (!s || typeof s.total !== 'number' || s.total < AUTO_THRESHOLD) continue
    if (done[sid]) continue                              // уже переезжал сам
    let agent = null
    try { agent = agents && agents.get ? agents.get(sid) : null } catch (e) {}
    if (!agent || !agent.session) continue               // холодная сессия — не наша
    if (agent.status === 'running') continue             // живой ход — не трогаем
    autoRunning = true
    try {
      writeStatus('compact', 'авто-сжатие: порог ' + Math.round(s.total / 1000) + 'k токенов достигнут')
      /*RU 31.12: помечаем done при ЛЮБОМ исходе (урок 31.12: при ошибке компакции
      без метки авто-режим повторял попытку каждые 15 с и жёг платные токены).
      Повторить вручную всегда можно обычным /moveon. */
      try {
        const result = await moveon(ctx, {
          agent,
          signal: new AbortController().signal,
          commandId: 'auto-' + randomUUID(),
        })
        autoDoneMark(sid, result && result.kind === 'success' ? 'success' : 'failed')
      } catch (e) {
        autoDoneMark(sid, 'failed')
      }
    } finally {
      autoRunning = false
    }
    return                                               // одна сессия за проход
  }
}

async function moveon(ctx, invocation) {
  const session = invocation.agent ? invocation.agent.session : undefined;
  /*RU: signal-detach 29.12.2026: не слушаем invocation.signal — уход из чата
  больше не абортирует команду, /moveon доводит переезд до конца. */
  const signal = new AbortController().signal;
  writeStatus('compact', 'сжимаю историю чата');

  // 1. Сжатие журнала. Отказ — не провал команды: дальше берём checkpoint.
  let freshCompaction = false;
  let compacted = 0;
  let compactFail = '';
  try {
    const r = await ctx.compaction.compactNow(invocation.agent, signal, invocation.commandId);
    if (r === null) {
      compactFail = 'compress-none';
    } else {
      freshCompaction = true;
      compacted = r.shadowedSeqs ? r.shadowedSeqs.length : 0;
    }
  } catch (e) {
    compactFail = e && e.message ? e.message : String(e);
  }

  // 2. Саммари: свежий файл (только после успешной компакции) → checkpoint журнала.
  let summary = freshCompaction ? readLastSummary() : '';
  let src = freshCompaction ? 'компакции' : '';
  if (!summary) {
    const cp = lastCheckpointSummary(session);
    if (cp) {
      summary = cp;
      src = 'checkpoint';
    }
  }
  if (summary.length === 0) {
    const why = compactFail === 'compress-none'
      ? 'сжимать нечего и checkpoint в журнале не найден'
      : 'компакция не удалась: ' + compactFail.slice(0, 140);
    writeStatus('error', 'саммари не собрано: ' + why);
    return { kind: 'error', text: 'Саммари не собрано (' + why + '). Переезд отменён.' };
  }

  // 3. Саммари в буфер обмена (запасной путь для ручной вставки).
  writeStatus('summary', 'саммари собрано (' + Math.round(summary.length / 1000) + 'K символов' + (src ? ', из ' + src : '') + ') — кладу в буфер');
  const copied = await toClipboard(summary);
  writeStatus('create', 'создаю новый чат');

  // 4. Новый чат В ТОМ ЖЕ workspace — иначе UI его не показывает.
  let newId = '';
  let cwd = '';
  let sc;
  try { cwd = session && session.header ? session.header.cwd : ''; } catch (e) {}
  try {
    sc = ctx.get('sessionController') || ctx.get('sessions');
    if (!sc) throw new Error('sessionController недоступен');
    const target = {};
    try {
      const reg = ctx.get('workspaceRegistry');
      if (reg && cwd) {
        const ws = await reg.resolveByPath(cwd);
        if (ws) target.workspaceId = ws.id;
      }
    } catch (e) {
      // registry недоступен/путь не найден — ниже попробуем cwd
    }
    if (!target.workspaceId && cwd) target.cwd = cwd;
    const created = await sc.create(target);
    newId = created && created.sessionId ? String(created.sessionId) : '';
    writeStatus('prompt', 'новый чат создан — отправляю саммари первым сообщением');
  } catch (e) {
    writeStatus('error', 'новый чат не создался. Саммари в буфере обмена.');
    return { kind: 'error', text: 'Новый чат не создался (' + (e && e.message ? e.message : String(e)).slice(0, 140) + '). Саммари оставлено в буфере обмена.' };
  }

  // 5. Название нового чата (best effort).
  let newTitle = '';
  try {
    const old = currentTitle(session);
    newTitle = 'Сжатый: ' + (old || 'чат');
    await sc.rename({ sessionId: newId, title: newTitle });
  } catch (e) {
    newTitle = '';
    // сервис названия может быть не смонтирован — чат останется безымянным
  }

  // 6. САМОЕ ГЛАВНОЕ: отправить саммари первым сообщением — ход агента создаст
  //    opencode-пару движка, без которой UI не показывает чат в списке.
  //    NB: sc.prompt — Remote-обёртка: второй аргумент — AbortSignal (не source!),
  //    source обёртка строит сама из requestId; null на месте сигнала даёт
  //    «Cannot read properties of null (reading 'throwIfAborted')» (живой случай 19:23).
  let sent = false;
  let sendError = '';
  try {
    const r = await sc.prompt(
      { sessionId: newId, requestId: randomUUID(), content: [{ type: 'text', text: summary }] },
      signal
    );
    sent = !!(r && r.accepted);
  } catch (e) {
    sendError = e && e.message ? e.message : String(e);
  }

  const parts = [];
  if (freshCompaction) {
    parts.push('Сжато: ' + compacted + ' записей истории.');
  } else if (compactFail === 'compress-none') {
    parts.push('Чат уже сжат — беру существующий checkpoint.');
  } else {
    parts.push('Компакция не удалась (' + compactFail.slice(0, 80) + ') — беру существующий checkpoint.');
  }
  if (sent) {
    parts.push('Саммари (' + Math.round(summary.length / 1000) + 'K символов, из ' + src + ') отправлено в новый чат первым сообщением — ход агента пошёл.');
  } else {
    parts.push(copied
      ? 'Саммари (' + Math.round(summary.length / 1000) + 'K символов) — в буфере обмена, но авто-отправка не прошла' + (sendError ? ': ' + sendError.slice(0, 80) : '') + '.'
      : 'Саммари сохранено в ~\\.openharn\\last-compaction-summary.txt, авто-отправка не прошла.');
  }
  if (sent) {
    parts.push('Чат' + (newTitle ? ' «' + newTitle + '»' : '') + ' появится в списке этого проекта через несколько секунд (мост создаёт пару движка). Если не видно — F5.');
  } else {
    parts.push('Новый чат (' + newId.slice(0, 18) + '…) создан, но пока невидим в списке: открой его через поиск или нажми в нём первое сообщение. Саммари — в буфере (Ctrl+V).');
  }
  const finalText = parts.join(' ');
  writeStatus('done', finalText);
  return { kind: 'success', text: finalText };
}

export function apply(ctx) {
  const handler = (invocation) => moveon(ctx, invocation);
  const def = (n) => ({
    definitionId: CommandDefinitionId('openharn-command-moveon'),
    name: n,
    description: 'Сжать контекст (бесплатно) и переехать: саммари само отправится в новый видимый чат',
    handler,
  });
  const regLog = (m) => { try { fs.appendFileSync(path.join(os.homedir(), '.openharn', 'command-moveon.log'), new Date().toISOString() + ' ' + m + String.fromCharCode(10)); } catch (e) {} };
  try { ctx.commands.register(def('moveon')); regLog('registered moveon v3'); }
  catch (e) { regLog('register FAIL: ' + (e && e.message ? e.message : String(e))); }
  /*RU: авто-компакция: порог 340k, проверка каждые 15 с, ход должен быть спокоен */
  try {
    if (autoTimer === null) {
      autoTimer = setInterval(() => { maybeAutoMoveon(ctx).catch(() => {}) }, AUTO_CHECK_MS);
      if (typeof autoTimer.unref === 'function') autoTimer.unref();
      regLog('auto-moveon timer on: threshold ' + AUTO_THRESHOLD + ', every ' + AUTO_CHECK_MS + 'ms');
    }
  } catch (e) {
    regLog('auto-moveon timer FAIL: ' + (e && e.message ? e.message : String(e)));
  }
}

export { name, inject };
