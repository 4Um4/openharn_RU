# OpenHarn RU

**Русский форк [OpenHarn](https://github.com/StageCodes/openharn)** (автор — [StageCodes](https://github.com/StageCodes), лицензия [MIT](LICENSE)) — спасибо ему за отличную оболочку! Этот репозиторий расширяет оригинал плагинами и исправлениями, которые использует автор форка ([4Um4](https://github.com/4Um4)). Лицензия сохранена — MIT.

**Что такое OpenHarn:** нативная десктопная оболочка, превращающая [OpenCode](https://opencode.ai) в полноценный агентский рабочий стол: рабочие пространства, сессии, стриминг, вызовы инструментов. Интерфейс — [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (DSH), движок — OpenCode через HTTP/SSE.

## Что добавлено в этом форке

- **Плагин «Глаз» (`openharn-eye`)** — приложенная к чату картинка описывается бесплатной vision-моделью; текстовое описание подставляется в чат, так что любая модель «видит» изображения. Поддержка PNG/JPEG/WEBP/ICO.
- **Плагины интерфейса**: просмотр картинок (`openharn-image-view`), переход по ответам (`openharn-assistant-jump`), статус фоновых задач (`openharn-bg-wait`, `openharn-dl-status`, `openharn-wait-eta`), панель файлов (`openharn-file-dock`).
- **Контекстное меню правого клика**: подсказки орфографии, буфер обмена, копирование картинок.
- **Исправлена потеря истории чатов**: мост теперь пишет пары `tool/call → tool/result` в журнал сессии и закрывает прерванные вызовы штатной abort-парой. Раньше журнал с прерванным вызовом отвергался ридером (`not-started error requires an object`), и вся сессия исчезала из списка после перезапуска.
- **Поддержка OpenCode 2.x** в проекции событий.
- **Готовый профиль провайдера** `profiles/plusvibe.template.yml` (baseURL и модели; API-ключ передаётся переменной окружения, в репозитории не хранится).

Все плагины лежат в `user-plugins/`, пресет-патчи — в `patches/`.

## Установка из исходников

```powershell
npm install
npm run apply-ru     # применить RU-пресеты (компакция через RU-провайдера)
npm start
```

Для провайдера из `profiles/plusvibe.template.yml` задай переменную окружения `PLUSVIBE_API_KEY` (сам ключ в репозитории не хранится и не должен попадать в коммиты).

> Electron зафиксирован на `44.11.5` — загрузчик DSH-рантайма принимает только определённые версии Electron.

## Сборка портативной версии

```
npm install
npm run dist
```

Результат: `dist\OpenHarn-win32-x64\` — папка, работающая на любой Windows x64 без Node.js и предустановленного OpenCode.

## Как это работает

```
Electron window (app/main.cjs + app/context-menu.cjs)
  └─ spawns the web UI server (dsh web --patch profiles/opencode.local.yml)
       └─ Cordis patch replaces the built-in agent loop with
          packages/opencode-bridge — an OpenCode-backed AgentFactory
               └─ spawns / attaches to `opencode serve` (the engine)
                    └─ openharn-eye: картинки описываются vision-моделью
```

Мост ([packages/opencode-bridge](packages/opencode-bridge)) проецирует каждое событие движка (стриминг, вызовы инструментов, результаты, разрешения, usage) в журнал сессии, поэтому UI показывает обычную переписку с живым трейсом. Связи сессий сохраняются — чаты переживают перезагрузку страницы и перезапуск приложения.

## Отличие от десктоп-приложения OpenCode

У OpenCode есть свои интерфейсы (TUI и десктоп) — и они хороши. OpenHarn идёт другим путём: OpenCode используется строго как движок через HTTP/SSE API, а вся оболочка — от DeepSeek Harness. Ничего в самом OpenCode не форкается и не модифицируется; мост подключается патч-оверлеем.

## Благодарности

- [StageCodes](https://github.com/StageCodes/openharn) — оригинальный OpenHarn (MIT)
- [DeepSeek Harness (DSH)](https://www.npmjs.com/package/@deepseek-ai/dsh) — оболочка интерфейса
- [OpenCode](https://opencode.ai) — движок агента
- [Onest](https://github.com/antonkochev/onest) — шрифт (SIL OFL 1.1)

## Лицензия

[MIT](LICENSE) — унаследована от оригинального проекта.

## EKR — поиск по архитектурным знаниям проекта (ekr/)

Локальный MCP-сервер: гибридный поиск (ID-канал + BM25+pymorphy3 + эмбеддинги Qwen3-Embedding
через llama.cpp + граф ADR/сессий/гейтов), контекст с доказательствами (файл:строки, статус,
слой истины, git SHA), история сессий с маскированием личных путей. Подключается секцией
mcp.servers.ekr в opencode.json. Установка и замеры — ekr/README.md, интеграция — ekr/docs/ИНТЕГРАЦИЯ.md.
