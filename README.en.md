# OpenHarn RU (English summary)

**Russian fork of [OpenHarn](https://github.com/StageCodes/openharn)** by [StageCodes](https://github.com/StageCodes) (MIT) — maintained by [4Um4](https://github.com/4Um4). Full documentation is in [README.md](README.md) (Russian).

What this fork adds on top of upstream 0.1.1:

- **`openharn-eye` vision plugin** — attached images are described by a free vision model and the description is injected into the chat, so any model "sees" images (PNG/JPEG/WEBP/ICO).
- **UI plugins**: image viewer, assistant-jump, background-task status, download status, wait ETA, file dock (`user-plugins/`).
- **Right-click context menu** (spellcheck, clipboard, image copy) via `app/context-menu.cjs`.
- **Fixed session-history loss**: the bridge now records `tool/call → tool/result` pairs and closes interrupted calls with a canonical abort pair. Previously a journal with an orphan result was rejected by the session reader (`not-started error requires an object`), making the whole session disappear from the list after an app restart.
- **OpenCode 2.x support** in event projection.
- **Provider template** `profiles/plusvibe.template.yml` (base URL + models only; the API key is passed via the `PLUSVIBE_API_KEY` environment variable and is never stored in the repository).

Install from source:

```
npm install
npm run apply-ru
npm start
```

License: [MIT](LICENSE) (inherited from upstream).
