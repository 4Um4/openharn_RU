// path: D:\OpenHurn\openharn_RU\patches\ru-server-patches\apply_server_patches.mjs
// Назначение: RU-патчи серверных модулей DSH (node_modules установки).
//   1) compaction-text-only-2: суммаризация получает историю без image-блоков
//     (бесплатные модели отклоняют картинки жёстким 400 free_vision_unsupported).
//     Патч compaction-text-only (без -2) и write-summary-cascade УДАЛЕНЫ 26.12:
//     в стоке 0.2.2-rc.5 каскадного пути суммаризации больше нет (единый
//     summarizeWithLlm), их заменяют -2 и write-summary-file.
//   2) summarization-fallback: только бесплатная plusvibe/glm-5.3-flash:free,
//     никогда latest/agentTarget (модели движка — llm слой их не исполняет).
//   3) write-summary-file: текст саммари пишется в ~\.openharn\last-compaction-summary.txt
//     для команды /переезд (openharn-command-moveon).
// Запуск: node apply_server_patches.mjs (нужен перезапуск OpenHarn после).
// Идемпотентно: маркер пропускает повтор; ошибка — tmp удаляется, оригинал цел.
// В replacement намеренно нет backslash-escape: переносы строк внутри JS-строк
// делаются через String.fromCharCode(10), чтобы экранирование не ломало патч.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

// Путь до базы с node_modules можно переопределить (сборка: node_modules репо).
const RES = process.env.OPENHARN_APP_DIR || path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenHarn', 'resources', 'app');
const NL = String.fromCharCode(10);

const COMPACT_INDEX = path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js');

const stripImages = 'function(m){if(!Array.isArray(m.content))return m;var nc=m.content.filter(function(b){return b.type!==\'image\'});if(nc.length===0)nc=[{type:\'text\',text:\'[изображение, опущено при сжатии]\'}];return Object.assign({},m,{content:nc})}';

const PATCHES = [
  {
    id: 'compaction-text-only-2',
    marker: 'RU: compaction-text-only-2',
    file: COMPACT_INDEX,
    anchor: 'const messages = [...input.messages, deepFreeze({',
    replacement: '/*RU: compaction-text-only-2 26.12.2026*/ const messages = [...(input.messages.map(' + stripImageFunctionNL() + ')), deepFreeze({',
  },
  {
    id: 'summarization-fallback',
    // Цепочка configured ?? latest ?? agentTarget может выбрать opencode-модель
    // (модель чата/агента), которую DSH llm слой не умеет исполнять
    // («OpenCode models are executed by the OpenCode engine») — компакция падает.
    // Фолбэк: всегда бесплатная plusvibe/glm-5.3-flash:free.
    // Якорь от стока 0.2.2-rc.5 (26.12): в нём const вместо let.
    marker: 'RU: summarization-fallback',
    file: COMPACT_INDEX,
    anchor: 'const target = configured ?? latest ?? agentTarget;',
    replacement: 'const target = configured ?? { provider: "plusvibe", model: "glm-5.3-flash:free" };/*RU: summarization-fallback 26.12.2026: only free GLM, never latest/agentTarget*/',
  },
  {
    id: 'write-summary-file',
    marker: 'RU: write-summary-file',
    file: COMPACT_INDEX,
    anchor: 'if (!summary.some((block) => block.text.trim().length > 0)) throw new Error("summarization produced no text summary content");',
    replacement: 'if (!summary.some((block) => block.text.trim().length > 0)) { throw new Error("summarization produced no text summary content"); }' + NL +
      '/*RU: write-summary-file 26.12.2026*/ try { const f2 = process.getBuiltinModule("node:fs"); const p2 = process.getBuiltinModule("node:path"); const o2 = process.getBuiltinModule("node:os"); const d2 = p2.join(o2.homedir(), ".openharn"); f2.mkdirSync(d2, { recursive: true }); f2.writeFileSync(p2.join(d2, "last-compaction-summary.txt"), summary.map(b => b.text).join(String.fromCharCode(10)+String.fromCharCode(10)), "utf8"); } catch (e2) {}',
  },
];

function stripImageFunctionNL() {
  // функция-маппер изображений для RU-патчей text-only (замены без backslash-escape)
  return "function(m){if(!Array.isArray(m.content))return m;var nc=m.content.filter(function(b){return b.type!=='image'});if(nc.length===0)nc=[{type:'text',text:'[изображение опущено при сжатии]'}];return Object.assign({},m,{content:nc})}";
}

let problems = 0;
for (const patch of PATCHES) {
  try {
    if (!fs.existsSync(patch.file)) throw new Error('файл не найден: ' + patch.file);
    const text = fs.readFileSync(patch.file, 'utf8');
    if (text.includes(patch.marker)) {
      console.log('  [' + patch.id + '] уже применён — не трогаю.');
      continue;
    }
    const occurrences = text.split(patch.anchor).length - 1;
    if (occurrences !== 1) {
      throw new Error('якорь встречается ' + occurrences + ' раз (нужно 1) — сборка изменилась, обнови патч в репо');
    }
    const bak = patch.file + '.bak-ru';
    if (!fs.existsSync(bak)) fs.copyFileSync(patch.file, bak);
    const patched = text.replace(patch.anchor, patch.replacement);
    const tmp = patch.file + '.patch-tmp.js';
    fs.writeFileSync(tmp, patched);
    const check = spawnSync('node', ['--check', tmp], { encoding: 'utf8' });
    if (check.status !== 0) {
      fs.unlinkSync(tmp);
      throw new Error('node --check провалился: ' + String(check.stderr).slice(0, 300));
    }
    fs.renameSync(tmp, patch.file);
    console.log('  [' + patch.id + '] применён (бэкап: ' + path.basename(bak) + '). Нужен перезапуск OpenHarn.');
  } catch (error) {
    problems++;
    console.error('  [' + patch.id + '] ОШИБКА: ' + error.message);
  }
}

if (problems > 0) {
  console.error('Пришли этот текст мастеру целиком.');
  process.exit(1);
}
console.log('Серверные RU-патчи: всё в порядке.');
