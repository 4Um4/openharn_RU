// path: scripts/apply-ru-patches.mjs
// Назначение: применить RU-патчи openharn_RU после npm install:
//   1) пресеты DSH (patches/dsh-web-app-presets/*.yml) → node_modules/@deepseek-ai/
//      dsh-web-app/presets — маршрутизирует компакцию (сжатие длинных чатов) на
//      выбранный провайдер;
//   2) напомнить про переменную окружения PLUSVIBE_API_KEY, если используется
//      шаблон profiles/plusvibe.template.yml.
// Запуск: node scripts/apply-ru-patches.mjs  (или npm run apply-ru)
// Безопасность: идемпотентно; перезапись пресетов — единственная правка.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const PRESETS_SRC = path.join(ROOT, 'patches', 'dsh-web-app-presets');
const PRESETS_DST = path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets');

let done = 0;
const problems = [];

// 1. Пресеты
if (!fs.existsSync(PRESETS_DST)) {
  problems.push('пресеты назначения не найдены: ' + PRESETS_DST + ' — сначала npm install');
} else {
  for (const f of fs.readdirSync(PRESETS_SRC).filter((n) => n.endsWith('.yml'))) {
    fs.copyFileSync(path.join(PRESETS_SRC, f), path.join(PRESETS_DST, f));
    done++;
  }
  console.log(`✔ Пресеты применены (${done} файлов): компакция идёт через RU-провайдера.`);
}

// 1b. Компакция: каскадная суммаризация + стабильный суммаризатор
const COMPACT_SRC = path.join(ROOT, 'patches', 'dsh-compaction-basic');
const COMPACT_DST = path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic');
if (!fs.existsSync(COMPACT_DST)) {
  problems.push('dsh-compaction-basic не найден: ' + COMPACT_DST + ' — сначала npm install');
} else {
  for (const rel of ['lib/index.js']) {
    const src = path.join(COMPACT_SRC, rel);
    const dstf = path.join(COMPACT_DST, rel);
    if (fs.existsSync(src)) { fs.copyFileSync(src, dstf); done++; }
  }
  console.log('✔ Компакция пропатчена: каскадная суммаризация + flash-суммаризатор.');
}

// 2. Напоминание про ключ провайдера
const patchTemplate = path.join(ROOT, 'profiles', 'plusvibe.template.yml');
if (fs.existsSync(patchTemplate)) {
  const text = fs.readFileSync(patchTemplate, 'utf8');
  const envNames = [...text.matchAll(/apiKeyEnv:\s*(\w+)/g)].map((m) => m[1]);
  for (const env of new Set(envNames)) {
    const set = process.env[env] !== undefined && process.env[env].length > 0;
    console.log(set
      ? `✔ Переменная ${env} задана — провайдер будет работать.`
      : `• Задай переменную окружения ${env} (API-ключ провайдера), если нужен ${'RU'}-провайдер из profiles/plusvibe.template.yml. Сам ключ в репозитории НЕ хранится — так и задумано.`);
  }
}

if (problems.length) {
  for (const p of problems) console.error('✖ ' + p);
  process.exit(1);
}
