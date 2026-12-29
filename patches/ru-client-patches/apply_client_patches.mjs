// path: D:\OpenHurn\openharn_RU\patches\ru-client-patches\apply_client_patches.mjs
// Назначение: применяет RU-патчи к клиентским модулям установленной программы
//   (node_modules), которые нельзя чинить через cordis-патчи и репозиторий-
//   плагины. Сейчас один патч:
//   «draft-stay»: при переключении чатов черновик (текст + вложения) ОСТАЁТСЯ
//   в своём чате. Штатно DSH переносит черновик на открываемый чат — из-за
//   этого вложения «протекали» в соседний чат и исчезали из исходного.
//   Патч выключает перенос условием if(!1) — тело переноса остаётся
//   неактивным, скобочная структура не меняется (безопасно для минифицированного кода).
// Запуск: node apply_client_patches.mjs  (OpenHarn можно не закрывать: бандл
//   перечитается при следующей загрузке страницы — ревизия обновится по mtime).
// Идемпотентно: маркер патча пропускает повторное применение; при любом сбое
//   оригинал восстанавливается из бэкапа. После обновления OpenHarn якорь может
//   исчезнуть — скрипт сообщит, и патч нужно обновить в репо под новую сборку.
// Основные сущности: PATCHES (список {маркер, файл, якорь, замена}).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const APP = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenHarn');
// Путь до базы с node_modules можно переопределить (сборка: node_modules репо).
const RES = process.env.OPENHARN_APP_DIR || path.join(APP, 'resources', 'app');

const PATCHES = [
  {
    id: 'draft-stay',
    // Маркер присутствия патча (ищем в живом файле — идемпотентность).
    marker: 'RU: ctx-draft-stay',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js'),
    // Якорь обязан встречаться ровно один раз: начало блока переноса черновика
    // при переключении выбранной сессии (beforeOpen в selectWorkspace).
    anchor: 'nextId=>{if(sessionId!==void 0&&nextId!==sessionId){const from=inputHub.shell(sessionId);',
    // Условие переноса выключено; тело остаётся неисполнимым.
    replacement: 'nextId=>{if(!1){/*RU: ctx-draft-stay 26.12.2026: черновик (текст и вложения) не переезжает между чатами; восстановить — patches/ru-client-patches*/const from=inputHub.shell(sessionId);',
  },
  {
    id: 'draft-keep-t',
    // При выгрузке scope чата НЕ выпускать вложения (иначе они теряются
    // навсегда), а сохранить их id под sessionId до возврата в чат.
    marker: 'RU: draft-keep-t',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js'),
    anchor: 'for(const attachmentId of drafts)conversation?.releaseDraftAttachment(attachmentId)',
    replacement: '{if(drafts.length>0){/*RU: draft-keep-t 26.12.2026: вложения чата переживают выгрузку scope — висят в __orphanDrafts до возврата; освобождаются при отправке или закрытии приложения*/(conversation.__orphanDrafts??=(conversation.__orphanDrafts=new Map())).set(binding.sessionId,drafts)}}',
  },
  {
    id: 'draft-keep-r',
    // При (пере)создании shell чата вернуть отложенные вложения на место.
    // Дубли исключены: добавляются только id, которых ещё нет в композере.
    marker: 'RU: draft-keep-r',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js'),
    anchor: 'shell.setDraft(readConversationDraft(binding.sessionId));return shell}',
    replacement: 'shell.setDraft(readConversationDraft(binding.sessionId));{/*RU: draft-keep-r 26.12.2026: вернуть отложенные вложения в композер (без дублей)*/const _cv=this.rootCtx.get("conversation");const _or=_cv&&_cv.__orphanDrafts;const _ids=_or&&_or.get(binding.sessionId);if(Array.isArray(_ids)&&_ids.length>0){const _have=shell.snapshot&&Array.isArray(shell.snapshot.attachmentIds)?shell.snapshot.attachmentIds:[];const _add=_ids.filter(x=>_have.indexOf(x)===-1);if(_add.length>0)shell.addAttachments(_add);_or.delete(binding.sessionId)}}return shell}',
  },
  {
    id: 'attach-dedup',
    // Дедупликация чипов: addAttachments/addFiles добавляли id без проверки,
    // при переходах между чатами чипы плодились копиями (дубли в обоих чатах).
    // new Set убирает повторы в обоих местах (count: 2).
    marker: 'RU: attach-dedup',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js'),
    anchor: 'this.attachmentIds=[...this.attachmentIds,...ids]',
    replacement: 'this.attachmentIds=[...new Set([...this.attachmentIds,...ids])]/*RU: attach-dedup 26.12.2026*/',
    count: 2
  },
  {
    id: 'busy-steer',
    // При занятом агенте (живой ход) сообщение по умолчанию уходило В ОЧЕРЕДЬ
    // dsh и не доходило до моста, пока ход не закрыт: вопрос движка держит ход
    // открытым, из-за этого ответ Мастера «не отправлялся без остановки».
    // steer: ввод при живом ходе идёт вставкой — мост перехватывает его
    // (send -> #answerOpenForm) и отвечает форме вопроса, ход продолжается сам.
    marker: 'RU: busy-steer',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation', 'lib', 'client.js'),
    anchor: 'const DEFAULT_BUSY_ENTER_BEHAVIOR=`queue`',
    replacement: 'const DEFAULT_BUSY_ENTER_BEHAVIOR=`steer`/*RU: busy-steer 26.12.2026: ответ на вопрос движка доходит сразу — мост перехватывает ввод и отвечает формой, без остановки хода*/',
  },
  {
    id: 'branch-after-commands',
    // Ветвление (форк) блокировалось, если после последнего завершённого хода
    // есть карточки команд (например, /moveon оставляет command-ноды).
    // Форк идёт от seq хвоста хода и карточки после него не включает —
    // блокировка избыточна. Убираем только ||hasLaterChatNode: блокировка
    // «внутри хода после последнего текста были инструменты» сохраняется.
    marker: 'RU: branch-after-commands',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-client-ui-chat', 'lib', 'client.js'),
    anchor: 'branchUnavailable:data.branchUnavailable||hasLaterChatNode',
    replacement: 'branchUnavailable:data.branchUnavailable/*RU: branch-after-commands 29.12.2026: карточки команд (/moveon и др.) после хода не блокируют ветвление — форк идёт от seq хвоста*/',
  },
];

let problems = 0;

for (const patch of PATCHES) {
  try {
    if (!fs.existsSync(patch.file)) {
      throw new Error(`файл не найден: ${patch.file} (OpenHarn установлен по другому пути?)`);
    }
    const text = fs.readFileSync(patch.file, 'utf8');

    if (text.includes(patch.marker)) {
      console.log(`  [${patch.id}] уже применён — не трогаю.`);
      continue;
    }

    const required = patch.count || 1;
    const occurrences = text.split(patch.anchor).length - 1;
    if (occurrences !== required) {
      throw new Error(`якорь встречается ${occurrences} раз (нужно ровно 1) — сборка изменилась, обнови патч в репо`);
    }

    const bak = `${patch.file}.bak-ru`;
    if (!fs.existsSync(bak)) fs.copyFileSync(patch.file, bak);

    const patched = patch.count
        ? text.split(patch.anchor).join(patch.replacement)
        : text.replace(patch.anchor, patch.replacement);
    const tmp = `${patch.file}.patch-tmp.js`;
    fs.writeFileSync(tmp, patched);
    const check = spawnSync('node', ['--check', tmp], { encoding: 'utf8' });
    if (check.status !== 0) {
      fs.unlinkSync(tmp);
      throw new Error(`node --check провалился после патча: ${String(check.stderr).slice(0, 200)}`);
    }
    fs.renameSync(tmp, patch.file);
    console.log(`  [${patch.id}] применён (бэкап: ${path.basename(bak)}). Обнови страницу OpenHarn (F5) или перезапусти программу.`);
  } catch (error) {
    problems++;
    console.error(`  [${patch.id}] ОШИБКА: ${error.message}`);
  }
}

if (problems > 0) {
  console.error('Пришли этот текст мастеру целиком.');
  process.exit(1);
}
console.log('Клиентские RU-патчи: всё в порядке.');
