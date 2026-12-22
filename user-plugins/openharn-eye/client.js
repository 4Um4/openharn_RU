/**
 * Клиентская часть плагина openharn-eye («глаз» OpenHarn) — v3 (финал).
 *
 * Назначение: форма настроек на странице плагина (раздел «Плагины») — свои
 * контролы; значения читает/пишет через props.form (configForms, штатный
 * settings-путь). Мост (vision.js) читает cordis.patch.yml напрямую (TTL 2с) и
 * САМОВОССТАНАВЛИВАЕТ вставки из копий раз в 30с — перезаписи не страшны.
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-eye',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    var WRAP = { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0' };
    var ROW = { display: 'flex', flexDirection: 'column', gap: 4 };
    var LABEL = { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #9aa)' };
    var HINT = { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #778)', lineHeight: 1.45 };
    var FIELD = {
      background: 'var(--dsw-alias-bg-layer-1, #14161a)',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      border: '1px solid var(--dsw-alias-border-l2, #2a2d35)',
      borderRadius: 8,
      padding: '7px 10px',
      fontSize: 13,
      fontFamily: 'inherit',
      outline: 'none',
      width: '100%',
      boxSizing: 'border-box',
    };

    /** Модели по умолчанию (если form недоступна). */
    var FALLBACK = {
      enabled: true,
      model: 'opencode/hy4-flash-free',
      models: [
        'opencode/hy4-flash-free',
        'opencode/deepseek-v4.1-flash-free',
        'opencode/nemotron-3.5-super-vl-free',
        'opencode/mimo-v2.6-flash-free',
      ],
      prompt: '',
      timeoutMs: 180000,
    };

    /** Подпись модели. */
    function modelLabel(id) {
      var short = String(id).split('/')[1] ?? String(id);
      var names = {
        'hy4-flash-free': 'hy4-flash-free — быстрый баланс',
        'deepseek-v4.1-flash-free': 'deepseek-v4.1-flash-free — самый быстрый отклик',
        'nemotron-3.5-super-vl-free': 'nemotron-3.5-super-vl-free — vision-language NVIDIA',
        'mimo-v2.6-flash-free': 'mimo-v2.6-flash-free — понимает также аудио и видео',
      };
      return names[short] ?? short;
    }

    /**
     * Форма настроек: props.form — ConfigForm, который владелец страницы
     * «Плагины» передаёт в слот plugins.bundle.config (get/set — штатный
     * settings-путь). Фолбэк — встроенные дефолты (read-only).
     */
    function EyeConfigForm(props) {
      var form = props && props.form;
      var state = React.useState(null);
      var snap = state[0], setSnap = state[1];

      React.useEffect(function () {
        if (!form || !form.getSnapshot) return;
        setSnap(form.getSnapshot());
        return form.subscribe(function () { setSnap(form.getSnapshot()); });
      }, [form]);

      if (!form) return null;
      if (!snap) return null;
      if (snap.status === 'unavailable') {
        return React.createElement('div', { style: HINT },
          'Серверная часть плагина не загружена — настройки недоступны.');
      }
      if (snap.status !== 'ready') {
        return React.createElement('div', { style: HINT }, 'Настройки загружаются…');
      }
      var value = snap.value ?? FALLBACK;
      var write = function (field, v) { void form.set(field, v); };

      return React.createElement('div', { style: WRAP },
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: value.enabled !== false,
            onChange: function (e) { write('enabled', e.target.checked); },
          }),
          React.createElement('span', { style: { fontSize: 13 } }, 'Смотреть картинки моделью-«глазом»'),
        ),
        React.createElement('div', { style: HINT },
          'Выключите, чтобы OpenHarn перестал описывать картинки (вернётся прежнее поведение).'),
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: value.showThumbnails !== false,
            onChange: function (e) { write('showThumbnails', e.target.checked); },
          }),
          React.createElement('span', { style: { fontSize: 13 } }, 'Показывать миниатюры картинок в чате'),
        ),
        React.createElement('div', { style: HINT },
          'Миниатюры прикреплённых изображений прямо в сообщении, клик — оригинал.'),
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
          React.createElement('input', {
            type: 'checkbox',
            checked: value.convertIco !== false,
            onChange: function (e) { write('convertIco', e.target.checked); },
          }),
          React.createElement('span', { style: { fontSize: 13 } }, 'Конвертировать .ico → .png'),
        ),
        React.createElement('div', { style: HINT },
          'Кадры внутри .ico уже PNG — конвертация бесплатна (извлечение без перекодирования). ' +
          'Выключите, чтобы .ico уходили в модель как есть (провайдер их отвергнет).'),
        React.createElement('div', { style: ROW },
          React.createElement('span', { style: LABEL }, 'Модель-«глаз»'),
          React.createElement('select', {
            value: value.models.includes(value.model) ? value.model : value.models[0],
            style: FIELD,
            onChange: function (e) { write('model', e.target.value); },
          }, value.models.map(function (id) {
            return React.createElement('option', { key: id, value: id }, modelLabel(id));
          })),
          React.createElement('span', { style: HINT },
            'Все бесплатные. Фильтр провайдера блокирует детальное описание R18-контента — общие черты всё равно приходят.'),
        ),
        React.createElement('div', { style: ROW },
          React.createElement('span', { style: LABEL }, 'Таймаут описания, мс'),
          React.createElement('input', {
            type: 'number', min: 10000, max: 600000, step: 10000,
            value: Number.isFinite(value.timeoutMs) ? value.timeoutMs : 180000,
            style: FIELD,
            onBlur: function (e) {
              var n = Math.round(Number(e.target.value));
              if (isFinite(n)) write('timeoutMs', Math.min(600000, Math.max(10000, n)));
            },
            onKeyDown: function (e) { if (e.key === 'Enter') e.target.blur(); },
          }),
        ),
        React.createElement('div', { style: ROW },
          React.createElement('span', { style: LABEL }, 'Свой промпт описания (необязательно)'),
          React.createElement('textarea', {
            rows: 3,
            placeholder: 'Пусто — встроенный подробный промпт на русском',
            defaultValue: typeof value.prompt === 'string' ? value.prompt : '',
            style: Object.assign({ resize: 'vertical' }, FIELD),
            onBlur: function (e) { write('prompt', e.target.value); },
          }),
        ),
      );
    }

    /**
     * Миниатюры прикреплённых картинок в чате.
     *
     * Зачем: chain-слот «conversation.chat.user.before» рендерит ВСЕ свои
     * entries, поэтому миниатюры глаза добавляются к встроенному рендеру,
     * ничего не перебивая. Рефы картинок собираются из source defensively
     * (формат source у DSH не задокументирован): пусто — компонент даёт null.
     * Байты грузятся через sessions.readAttachment (контракт моста) в blob-URL;
     * клик открывает оригинал в новой вкладке.
     */
    /** Рекурсивный сбор image-рефов (глубина 5): формат source не задокументирован. */
    function collectImageRefs(node, depth, out) {
      if (!node || typeof node !== 'object' || depth > 5 || out.length > 64) return;
      if (Array.isArray(node)) {
        node.forEach(function (item) { collectImageRefs(item, depth + 1, out); });
        return;
      }
      if ((node.type === 'image' || node.kind === 'image') && node.attachment && node.attachment.attachmentId) {
        out.push(node.attachment);
        return;
      }
      Object.keys(node).forEach(function (key) {
        try { collectImageRefs(node[key], depth + 1, out); } catch (e) { /* неитерабельно */ }
      });
    }

    function EyeUserThumbnails(props) {
      // Флаг из настроек глаза: configForms может быть недоступен на клиенте —
      // тогда миниатюры рендерятся (компонент ничего не ломает в любом случае).
      try {
        var flag = props && props.eyeConfig && props.eyeConfig.showThumbnails;
        if (flag && typeof flag.getSnapshot === 'function' && flag.getSnapshot() === false) return null;
      } catch (e) { /* нет доступа к конфигу — рендерим */ }
      var source = props && props.source;
      // source — observable-store узла: снимок через getSnapshot(); под ним —
      // сообщение с content-блоками (формат DSH не задокументирован).
      var snapshot = source;
      try {
        if (snapshot && typeof snapshot === 'function') snapshot = snapshot();
        if (snapshot && typeof snapshot.getSnapshot === 'function') snapshot = snapshot.getSnapshot();
      } catch (e) { snapshot = null; }
      var refs = [];
      try { collectImageRefs(snapshot, 0, refs); } catch (e) { refs = []; }

      var state = React.useState({});
      var urls = state[0], setUrls = state[1];
      var sessions = props && props.sessions;

      React.useEffect(function () {
        if (refs.length === 0) return;
        var live = true;
        var created = [];
        Promise.all(refs.map(function (ref) {
          return readAttachmentUrl(sessions, ref).then(function (url) {
            if (url) created.push(url);
            return url;
          }).catch(function () { return null; });
        })).then(function (list) {
          if (live) setUrls(list.filter(function (u) { return u; }));
        });
        return function () {
          live = false;
          created.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
        };
      }, [refs.map(function (r) { return r.attachmentId; }).join('|')]);

      if (refs.length === 0) return null;
      if (urls.length === 0) return null;
      return React.createElement('div', { 'data-eye-thumbnails': true, style: { display: 'flex', flexWrap: 'wrap', gap: 6, padding: '2px 0' } },
        urls.map(function (u, i) {
          return React.createElement('img', {
            key: u,
            src: u,
            alt: 'Вложение ' + (i + 1),
            loading: 'lazy',
            decoding: 'async',
            style: { maxHeight: 140, maxWidth: 220, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', cursor: 'zoom-in', display: 'block' },
            onClick: function () { try { window.open(u, '_blank'); } catch (e) {} },
          });
        })
      );
    }

    /** Байты вложения -> blob-URL (readAttachment — контракт моста). */
    function readAttachmentUrl(sessions, ref) {
      if (!sessions || typeof sessions.readAttachment !== 'function') {
        return Promise.reject(new Error('сервис sessions недоступен'));
      }
      return Promise.resolve(sessions.readAttachment(ref)).then(function (result) {
        var data = result && result.data;
        if (!data) throw new Error('пустые данные вложения');
        var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        var type = (ref && ref.mediaType) || 'image/png';
        return URL.createObjectURL(new Blob([bytes], { type: type }));
      });
    }

    /**
     * Экспортируемый cordis-плагин: форма в keyed-слоте страницы «Плагины»
     * (ключ = имя пакета бандла, openharn-eye) и миниатюры в chain-слоте
     * перед пользовательскими сообщениями.
     */
    var plugin = {
      name: 'openharn-eye',
      inject: ['slots', 'sessions'],
      apply: function (ctx) {
        ctx.slots.inject('plugins.bundle.config', function () {
          return ctx.slots.register({ name: 'plugins.bundle.config', key: 'openharn-eye' }, EyeConfigForm);
        });
        ctx.slots.inject('conversation.chat.user.before', function () {
          return ctx.slots.register({
            name: 'conversation.chat.user.before',
            inject: function () {
              return {
                sessions: ctx.sessions,
                eyeConfig: ctx.configForms ? ctx.configForms['openharn-eye'] : undefined,
              };
            },
          }, EyeUserThumbnails);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
