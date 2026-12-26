// path: D:\OpenHurn\openharn_RU\patches\ru-server-patches\apply_server_patches.mjs
// Назначение: RU-патчи серверных модулей DSH (node_modules установки).
//   «compaction-text-only»: суммаризация при компакции получает историю
//   БЕЗ image-блоков (заменяются текстовой заглушкой). Бесплатные модели
//   провайдера отклоняют картинки жёстким 400 (free_vision_unsupported) —
//   без этого патча компакция в чатах с картинками невозможна вовсе.
//   Выход суммаризации фильтровался ядром и раньше (summaryText); теперь
//   чистится и вход.
// Запуск: node apply_server_patches.mjs (нужен перезапуск OpenHarn после).
// Идемпотентно: маркер патча пропускает повтор; ошибка → откат из бэкапа.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const RES = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'OpenHarn', 'resources', 'app');

const PATCHES = [
  {
    id: 'compaction-text-only',
    marker: 'RU: compaction-text-only',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js'),
    anchor: "messages: [...msgs, { role: 'user', content: [{ type: 'text', text: instruction }] }],",
    replacement: [
      "/*RU: compaction-text-only 26.12.2026: картинки истории не уходят в суммаризацию (бесплатные модели их отклоняют)*/",
      "messages: [...msgs.map(function(m){",
      "  if (!Array.isArray(m.content)) return m;",
      "  var nc = m.content.filter(function(b){ return b.type !== 'image'; });",
      "  if (nc.length === 0) nc = [{ type: 'text', text: '[изображение, опущено при сжатии]' }];",
      "  return Object.assign({}, m, { content: nc });",
      "}), { role: 'user', content: [{ type: 'text', text: instruction }] }],",
    ].join('\n'),
  },
  {
    id: 'compaction-text-only-2',
    // Второй путь суммаризации: прямая одночастная (истории до каскадного бюджета).
    marker: 'RU: compaction-text-only-2',
    file: path.join(RES, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js'),
    anchor: "const messages = [...input.messages, deepFreeze({",
    replacement: "/*RU: compaction-text-only-2 26.12.2026: картинки вычищаются из суммаризации и здесь; прочие поля сообщений сохраняются*/const messages = [...(function(ms){return ms.map(function(m){if(!Array.isArray(m.content))return m;var nc=m.content.filter(function(b){return b.type!=='image'});if(nc.length===0)nc=[{type:'text',text:'[изображение, опущено при сжатии]'}];return Object.assign({},m,{content:nc})})})(input.messages), deepFreeze({",
  },
];

let problems = 0;

for (const patch of PATCHES) {
  try {
    if (!fs.existsSync(patch.file)) throw new Error(`файл не найден: ${patch.file}`);
    const text = fs.readFileSync(patch.file, 'utf8');
    if (text.includes(patch.marker)) {
      console.log(`  [${patch.id}] уже применён — не трогаю.`);
      continue;
    }
    const occurrences = text.split(patch.anchor).length - 1;
    if (occurrences !== 1) {
      throw new Error(`якорь встречается ${occurrences} раз (нужно ровно 1) — версия изменилась, обнови патч в репо`);
    }
    const bak = `${patch.file}.bak-ru`;
    if (!fs.existsSync(bak)) fs.copyFileSync(patch.file, bak);
    const patched = text.replace(patch.anchor, patch.replacement);
    const tmp = `${patch.file}.patch-tmp.js`;
    fs.writeFileSync(tmp, patched);
    const check = spawnSync('node', ['--check', tmp], { encoding: 'utf8' });
    if (check.status !== 0) {
      fs.unlinkSync(tmp);
      throw new Error(`node --check провалился: ${String(check.stderr).slice(0, 200)}`);
    }
    fs.renameSync(tmp, patch.file);
    console.log(`  [${patch.id}] применён (бэкап: ${path.basename(bak)}). Нужен перезапуск OpenHarn.`);
  } catch (error) {
    problems++;
    console.error(`  [${patch.id}] ОШИБКА: ${error.message}`);
  }
}

if (problems > 0) { console.error('Пришли этот текст мастеру целиком.'); process.exit(1); }
console.log('Серверные RU-патчи: всё в порядке.');
