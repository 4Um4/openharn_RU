/**
 * Клиентская часть плагина openharn-file-dock.
 *
 * Назначение: работа с файлами, которые агент создал или изменил
 * (инструменты write/edit).
 *
 * Две части:
 *  1) Карточка в чате на результате записи файла (слоты tool.call.toolview
 *     с ключами "write" и "edit"): имя, папка и кнопки — Открыть
 *     (хостовый openFile или маршрут api/file), Копировать путь, В чат
 *     (вставить путь в композер), Переместить (вставить готовый запрос
 *     агенту). Компонент полностью защитный: любая ошибка — обычный
 *     рендер без карточки.
 *  2) Панель «Файлы» снизу справа (слот shell.overlay): последние
 *     созданные/изменённые файлы с теми же кнопками; сворачивается в
 *     пилюлю, позиции убираются крестиком. Панель справа, чтобы не
 *     пересекаться с полосой загрузок (openharn-dl-status, слева) и чипом
 *     bg-wait.
 *
 * Ограничение: клиент изолирован от диска, поэтому физальное перемещение
 * выполняет агент — кнопка «Переместить» вставляет готовый запрос в
 * композер (не вышло вставить — копирует в буфер обмена).
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-file-dock',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    // ---------- Стили ----------

    var CARD = {
      marginTop: 6,
      padding: '8px 10px',
      borderRadius: 10,
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03))',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
      maxWidth: '100%',
    };
    var NAME = { fontWeight: 600, fontSize: 13, color: 'var(--dsw-alias-label-primary, #e5e7eb)' };
    var DIR = {
      color: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      fontSize: 11,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    };
    var BTN_ROW = { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' };
    var BTN = {
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.06))',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      borderRadius: 7,
      fontSize: 11,
      padding: '2px 7px',
      cursor: 'pointer',
      flex: 'none',
      lineHeight: 1.4,
    };
    var BTN_ACTIVE = { background: 'var(--dsw-alias-success, rgba(74,222,128,.3))' };

    var DOCK = {
      position: 'fixed',
      right: 16,
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
      padding: '8px 10px',
      borderRadius: 12,
      background: 'var(--dsw-alias-button-floating-fill, rgba(30, 32, 38, 0.92))',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      fontSize: 12,
      lineHeight: 1.35,
      boxShadow: 'var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.35))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      zIndex: 7,
      width: 340,
      maxWidth: 'calc(100vw - 32px)',
    };
    var DOCK_HEAD = { display: 'flex', alignItems: 'center', gap: 6 };
    var DOCK_TITLE = { fontWeight: 600 };
    var DOCK_ITEM = {
      display: 'flex',
      flexDirection: 'column',
      gap: 3,
      padding: '6px 8px',
      borderRadius: 8,
      background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.05))',
    };

    // ---------- Вспомогательные функции ----------

    /** URL файла через маршрут-гейт (как у встроенного предпросмотра). */
    function fileUrl(path) {
      try { return new URL('api/file?path=' + encodeURIComponent(path), document.baseURI).href; }
      catch (e) { return null; }
    }

    /** Открыть файл: хостовая функция, иначе новая вкладка с api/file. */
    function openPath(path, hostOpen) {
      if (typeof hostOpen === 'function') {
        try { hostOpen(path); return; } catch (e) { /* ниже запасной путь */ }
      }
      var url = fileUrl(path);
      if (url !== null) window.open(url, '_blank');
    }

    /** Копирование в буфер: Clipboard API, затем запасной execCommand. */
    function legacyCopy(text) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand ? document.execCommand('copy') : false;
        document.body.removeChild(ta);
        return ok;
      } catch (e) { return false; }
    }

    function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(text).then(
            function () { return true; },
            function () { return legacyCopy(text); }
          );
        }
      } catch (e) { /* ниже запасной путь */ }
      return Promise.resolve(legacyCopy(text));
    }

    /**
     * Вставка текста в композер чата: textarea/input через нативный сеттер
     * (чтобы React увидел изменение), contenteditable через insertText.
     * @returns {boolean} удалось ли
     */
    function tryInsertIntoComposer(text) {
      try {
        var seat = document.querySelector('[data-composer-seat]');
        if (seat === null) return false;
        var area = seat.querySelector('textarea') || seat.querySelector('[contenteditable="true"]');
        if (area === null) return false;
        if (area.tagName === 'TEXTAREA' || area.tagName === 'INPUT') {
          var proto = area.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          if (!setter) return false;
          var curValue = area.value || '';
          var glue = curValue === '' || /\s$/.test(curValue) ? '' : ' ';
          setter.call(area, curValue + glue + text);
          area.dispatchEvent(new window.Event('input', { bubbles: true }));
          area.focus();
          return true;
        }
        area.focus();
        if (document.execCommand) {
          var ok = document.execCommand('insertText', false, text);
          if (ok) return true;
        }
        return false;
      } catch (e) { return false; }
    }

    /** Имя файла из пути. */
    function baseName(path) {
      var s = String(path).replace(/[\\/]+$/, '');
      var i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
      return i === -1 ? s : s.slice(i + 1);
    }

    /** Папка из пути (без имени файла). */
    function dirName(path) {
      var s = String(path).replace(/[\\/]+$/, '');
      var i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
      return i === -1 ? '' : s.slice(0, i);
    }

    /** Укорачивание строки посередине. */
    function midEllipsis(s, max) {
      s = String(s);
      if (s.length <= max) return s;
      var half = Math.floor((max - 1) / 2);
      return s.slice(0, half) + '…' + s.slice(s.length - half);
    }

    /**
     * Путь к файлу из результата инструмента: сначала аргументы вызова
     * (write/edit несут path), затем текст результата (наши форматы ответов).
     * @returns {string|null}
     */
    function extractPath(block) {
      var args = block && block.call && block.call.args;
      if (args && typeof args === 'object' && typeof args.path === 'string' && args.path.trim() !== '') {
        return args.path.trim();
      }
      var text = '';
      if (block && Array.isArray(block.content)) {
        var parts = [];
        for (var i = 0; i < block.content.length; i++) {
          var part = block.content[i];
          if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
        }
        text = parts.join('\n');
      }
      if (text === '') return null;
      var m = text.match(/Wrote file successfully:\s*([^\n]+)/i);
      if (m && m[1]) return m[1].trim();
      m = text.match(/Edited\s+([^\n]+?)\s*\(/i);
      if (m && m[1]) return m[1].trim();
      m = text.match(/Saved image:\s*([^\n]+?)(?:\s*\(|\s*$)/m);
      if (m && m[1]) return m[1].trim();
      m = text.match(/[A-Za-z]:[\\/][^\s"'»)\]]+/);
      if (m) return m[0].replace(/[)\]},.]+$/, '');
      return null;
    }

    // ---------- Общий список последних файлов ----------

    var recentFiles = []; // { path, at } — живёт, пока открыто приложение

    // Скрытые пути (крестик «Убрать из панели»): RU 26.12.2026.
    // Хранятся в localStorage, иначе повторный рендер карточек write/edit
    // из истории чата воскрешал убранные пути — панель лезла в каждом чате.
    var HIDDEN_KEY = 'openharn.file-dock.hidden';
    var hiddenList = [];
    try {
      var hiddenRaw = localStorage.getItem(HIDDEN_KEY);
      var hiddenArr = hiddenRaw ? JSON.parse(hiddenRaw) : null;
      if (Array.isArray(hiddenArr)) {
        for (var hi = 0; hi < hiddenArr.length; hi++) {
          if (typeof hiddenArr[hi] === 'string') hiddenList.push(hiddenArr[hi]);
        }
      }
    } catch (e) { /* нет хранилища — пустой список */ }

    /** Запомнить скрытый путь навсегда (переживает перезагрузку окна). */
    function hidePath(path) {
      var i = hiddenList.indexOf(path);
      if (i !== -1) hiddenList.splice(i, 1);
      hiddenList.unshift(path);
      if (hiddenList.length > 200) hiddenList.length = 200;
      try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(hiddenList)); } catch (e) { /* нет хранилища */ }
    }

    function remember(path) {
      if (hiddenList.indexOf(path) !== -1) return; // убран крестиком — не воскрешаем
      for (var i = recentFiles.length - 1; i >= 0; i--) {
        if (recentFiles[i].path === path) recentFiles.splice(i, 1);
      }
      recentFiles.unshift({ path: path, at: Date.now() });
      if (recentFiles.length > 12) recentFiles.length = 12;
    }

    // ---------- Кнопка с подтверждением «✓» ----------

    function ActionButton(props) {
      var st = React.useState(false);
      var on = st[0], setOn = st[1];
      var timerRef = React.useRef(null);
      React.useEffect(function () {
        return function () { if (timerRef.current !== null) window.clearTimeout(timerRef.current); };
      }, []);
      var click = function (e) {
        e.stopPropagation();
        try { props.onClick(); } catch (err) { /* кнопка не должна ломать чат */ }
        setOn(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(function () { setOn(false); }, 1200);
      };
      return React.createElement('button', {
        style: on ? Object.assign({}, BTN, BTN_ACTIVE) : BTN,
        onClick: click,
        title: props.title || props.label,
        type: 'button',
      }, on ? '✓' : props.label);
    }

    // ---------- Карточка файла (в чате) ----------

    function buildCard(path, hostOpen) {
      var name = baseName(path);
      var dir = dirName(path);
      return React.createElement('div', { style: CARD },
        React.createElement('div', { style: NAME }, '📄 ' + name),
        dir !== '' ? React.createElement('div', { style: DIR, title: dir }, midEllipsis(dir, 80)) : null,
        React.createElement('div', { style: BTN_ROW },
          React.createElement(ActionButton, {
            label: 'Открыть', title: 'Открыть файл',
            onClick: function () { openPath(path, hostOpen); },
          }),
          React.createElement(ActionButton, {
            label: 'Копировать путь', title: 'Скопировать полный путь',
            onClick: function () { copyText(path); },
          }),
          React.createElement(ActionButton, {
            label: 'В чат', title: 'Вставить путь в поле ввода',
            onClick: function () { if (!tryInsertIntoComposer(path)) copyText(path); },
          }),
          React.createElement(ActionButton, {
            label: 'Переместить', title: 'Подготовить запрос агенту на перемещение',
            onClick: function () {
              var ask = 'Перемести файл ' + path + ' в папку ';
              if (!tryInsertIntoComposer(ask)) copyText(ask);
            },
          }),
        ),
      );
    }

    function FileToolView(props) {
      try {
        if (!props || props.phase !== 'result' || !props.block) return null;
        if (props.block.isError) return null; // неудачная запись — карточки нет
        var path = extractPath(props.block);
        if (path === null || path === '') return null;
        remember(path);
        return buildCard(path, typeof props.openFile === 'function' ? props.openFile : null);
      } catch (e) { return null; }
    }

    // ---------- Панель «Файлы» (снизу справа) ----------

    // --- Перетаскивание панели мышью (RU 26.12.2026) ---
    // Позиция хранится в localStorage; пока она задана, авто-расчёт от
    // композера не применяется. Двойной клик возвращает авто-позицию.
    var POS_KEY_DOCK = 'openharn.pos.file-dock';
    function loadSavedDockPos() {
      try {
        var raw = localStorage.getItem(POS_KEY_DOCK);
        if (raw) {
          var p = JSON.parse(raw);
          if (p && typeof p.right === 'number' && typeof p.bottom === 'number') return p;
        }
      } catch (e) { /* нет хранилища — авто-позиция */ }
      return null;
    }

    function FileDock() {
      var st = React.useState(function () {
        // Дефолт — свёрнутая пилюля (RU 26.12.2026): панель не должна сама
        // разворачиваться при переключении чатов и перегораживать текст.
        // Выбор пользователя живёт в localStorage: React-состояние теряется
        // при перемонтировании слота shell.overlay при смене чата.
        var collapsed = true;
        try { if (localStorage.getItem('openharn.file-dock.collapsed') === '0') collapsed = false; }
        catch (e) { /* нет хранилища — дефолт */ }
        return { files: [], collapsed: collapsed, style: null };
      });
      var cur = st[0], setCur = st[1];
      var posSt = React.useState(loadSavedDockPos);
      var savedPos = posSt[0], setSavedPos = posSt[1];
      var draggedAt = React.useRef(0); // подавление клика после drag

      /** Общий drag-обработчик для пилюли и заголовка панели. */
      var startDrag = function (e) {
        if (e.button !== 0) return;
        var startX = e.clientX, startY = e.clientY;
        var base = savedPos !== null ? savedPos
          : { right: parseFloat(cur.style && cur.style.right) || 16, bottom: parseFloat(cur.style && cur.style.bottom) || 16 };
        var moved = false;
        var move = function (ev) {
          var dx = ev.clientX - startX, dy = ev.clientY - startY;
          if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
          moved = true;
          draggedAt.current = Date.now();
          e.preventDefault && e.preventDefault();
          setSavedPos({
            right: Math.max(0, Math.min(window.innerWidth - 60, base.right - dx)),
            bottom: Math.max(0, Math.min(window.innerHeight - 40, base.bottom - dy)),
          });
        };
        var up = function () {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          if (moved) {
            setSavedPos(function (p) {
              try { localStorage.setItem(POS_KEY_DOCK, JSON.stringify(p)); } catch (e2) {}
              return p;
            });
          }
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };
      /** Двойной клик — вернуть авто-позицию (от композера). */
      var resetPos = function () {
        try { localStorage.removeItem(POS_KEY_DOCK); } catch (e2) {}
        setSavedPos(null);
      };
      /** Клики внутри пилюли/заголовка не срабатывают сразу после drag. */
      var clickGuard = function (fn) {
        return function (e) {
          if (Date.now() - draggedAt.current < 250) return;
          fn(e);
        };
      };

      var dockStyle = savedPos !== null
        ? { right: savedPos.right + 'px', bottom: savedPos.bottom + 'px' }
        : cur.style;

      var toggle = function () {
        setCur(function (prev) {
          var next = !prev.collapsed;
          try { localStorage.setItem('openharn.file-dock.collapsed', next ? '1' : '0'); } catch (e2) { /* нет хранилища */ }
          return Object.assign({}, prev, { collapsed: next });
        });
      };
      var dismiss = function (path) {
        hidePath(path); // убранный путь больше не возвращается из истории чатов
        for (var i = recentFiles.length - 1; i >= 0; i--) {
          if (recentFiles[i].path === path) recentFiles.splice(i, 1);
        }
        setCur(function (prev) { return Object.assign({}, prev, { files: recentFiles.slice(0, 3) }); });
      };

      React.useEffect(function () {
        var update = function () {
          var seat = document.querySelector('[data-composer-seat]');
          var bottom = 16;
          if (seat !== null) {
            var r = seat.getBoundingClientRect();
            if (r.top > 0 && r.top < window.innerHeight) bottom = window.innerHeight - r.top + 12;
          }
          var files = recentFiles.slice(0, 3);
          var style = files.length > 0 ? { bottom: Math.round(bottom) + 'px' } : null;
          setCur(function (prev) {
            var sameFiles = prev.files.length === files.length;
            if (sameFiles) {
              for (var i = 0; i < files.length; i++) {
                if (prev.files[i].path !== files[i].path) { sameFiles = false; break; }
              }
            }
            var sameStyle = (prev.style === null && style === null)
              || (prev.style !== null && style !== null && prev.style.bottom === style.bottom);
            if (sameFiles && sameStyle) return prev;
            return { files: files, collapsed: prev.collapsed, style: style };
          });
        };
        update();
        var timer = window.setInterval(update, 1000);
        window.addEventListener('resize', update);
        return function () {
          window.clearInterval(timer);
          window.removeEventListener('resize', update);
        };
      }, []);

      if (cur.files.length === 0 || cur.style === null) return null;

      if (cur.collapsed) {
        return React.createElement('div', {
          style: Object.assign({}, DOCK, dockStyle, { width: 'auto', padding: '5px 10px', cursor: 'grab' }),
          title: 'Перетащи мышью; двойной клик — вернуть на место',
          onMouseDown: startDrag,
          onDoubleClick: resetPos,
        }, React.createElement('span', {
          onClick: clickGuard(toggle), style: { cursor: 'pointer' },
        }, '📄 Файлы (' + cur.files.length + ')'));
      }

      var rows = cur.files.map(function (f, i) {
        var name = baseName(f.path);
        var dir = dirName(f.path);
        return React.createElement('div', { key: f.path + ':' + i, style: DOCK_ITEM },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            React.createElement('span', {
              style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 },
              title: f.path,
            }, '📄 ' + name),
            React.createElement('button', {
              style: Object.assign({}, BTN, { padding: '0 6px' }),
              title: 'Убрать из панели',
              onClick: function () { dismiss(f.path); },
            }, '×'),
          ),
          dir !== '' ? React.createElement('div', { style: DIR, title: dir }, midEllipsis(dir, 44)) : null,
          React.createElement('div', { style: BTN_ROW },
            React.createElement(ActionButton, { label: 'Открыть', title: 'Открыть файл', onClick: function () { openPath(f.path, null); } }),
            React.createElement(ActionButton, { label: 'Копир.', title: 'Скопировать полный путь', onClick: function () { copyText(f.path); } }),
            React.createElement(ActionButton, { label: 'В чат', title: 'Вставить путь в поле ввода', onClick: function () {
              if (!tryInsertIntoComposer(f.path)) copyText(f.path);
            } }),
            React.createElement(ActionButton, { label: 'Переместить', title: 'Подготовить запрос агенту', onClick: function () {
              var ask = 'Перемести файл ' + f.path + ' в папку ';
              if (!tryInsertIntoComposer(ask)) copyText(ask);
            } }),
          ),
        );
      });

      return React.createElement('div', { style: Object.assign({}, DOCK, dockStyle) },
        React.createElement('div', {
          style: Object.assign({}, DOCK_HEAD, { cursor: 'grab' }),
          title: 'Перетащи мышью; двойной клик — вернуть на место',
          onMouseDown: startDrag,
          onDoubleClick: resetPos,
        },
          React.createElement('span', { style: DOCK_TITLE }, 'Файлы'),
          React.createElement('span', { style: DIR }, 'последние ' + cur.files.length),
          React.createElement('span', {
            style: Object.assign({}, BTN, { marginLeft: 'auto', cursor: 'pointer' }),
            onClick: clickGuard(toggle), title: 'Свернуть',
          }, '—'),
        ),
        rows,
      );
    }

    // ---------- Экспортируемый cordis-плагин ----------

    var plugin = {
      name: 'openharn-file-dock',
      inject: ['slots'],
      apply: function (ctx) {
        // Карточки файла: инструменты записи/правки (имена ключей — имена тулов).
        ctx.slots.inject('tool.call.toolview', function* () {
          yield ctx.slots.register({ name: 'tool.call.toolview', key: 'write' }, FileToolView);
          yield ctx.slots.register({ name: 'tool.call.toolview', key: 'edit' }, FileToolView);
        });
        // Панель последних файлов — в оверлее чата (рядом с чипами).
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: 'openharn-file-dock' }, FileDock);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
