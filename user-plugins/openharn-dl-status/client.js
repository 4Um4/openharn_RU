/**
 * Клиентская часть плагина openharn-dl-status.
 *
 * Назначение: полоса «↓ команда… 45% (2м07с)» над композером, пока у движка
 * есть фоновые процессы (агент что-то качает в фоне). Данные — опросом API
 * движка: GET api/dl-status (список фоновых процессов) и GET api/dl-status/output?id=
 * (вывод процесса, из него берём проценты загрузчиков вида curl/aria2).
 * Относительный URL от document.baseURI — тот же приём, что у api/file в
 * openharn-image-view: авторизация у клиента уже есть, своя не нужна.
 *
 * Поведение:
 *  - нет фоновых процессов, чат закрыт или API недоступен — полоса скрыта,
 *    никаких ошибок юзеру не показываем;
 *  - проценты не распознались — показываем просто время и анимацию;
 *  - позиция считается как у openharn-bg-wait (над data-composer-seat),
 *    но на 40px выше, чтобы не пересекаться с его чипом «⏳ Фоновая задача».
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-dl-status',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    var POLL_MS = 1500;        // период опроса api/dl-status (прокси на движок через серверную часть плагина)
    var FETCH_TIMEOUT = 5000;  // таймаут одного запроса
    var MAX_ROWS = 3;          // сколько процессов показывать целиком
    var BOTTOM_OFFSET = 52;    // выше чипа openharn-bg-wait (~48px)

    // Стиль полосы — в духе чипа bg-wait (те же переменные темы).
    var STRIP = {
      position: 'fixed',
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      padding: '6px 10px',
      borderRadius: 10,
      background: 'var(--dsw-alias-button-floating-fill, rgba(30, 32, 38, 0.92))',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      fontSize: 12,
      lineHeight: 1.35,
      boxShadow: 'var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.35))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      zIndex: 7,
      pointerEvents: 'none',
      maxWidth: 640,
    };
    var ROW = { display: 'flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap', overflow: 'hidden' };
    var CMD = { overflow: 'hidden', textOverflow: 'ellipsis' };
    var DIM = { color: 'var(--dsw-alias-label-secondary, #9aa0a6)', flex: 'none' };
    var BAR_WRAP = { width: 72, height: 4, borderRadius: 2, background: 'rgba(128,128,128,.30)', overflow: 'hidden', flex: 'none' };
    var BAR = { height: '100%', background: 'var(--dsw-alias-label-primary, #e5e7eb)' };

    // Спиннер: своя анимация, чтобы не зависеть от чужих стилей.
    var STYLE_TAG = document.createElement('style');
    STYLE_TAG.textContent =
      '@' + 'keyframes openharn-dl-status-spin { to { transform: rotate(360deg); } }';
    document.head.appendChild(STYLE_TAG);

    /** Относительный URL API движка (как api/file у image-view). */
    function apiUrl(path) {
      try { return new URL('api/' + path, document.baseURI).href; }
      catch (e) { return null; }
    }

    /** GET JSON с таймаутом; любая ошибка -> null (полоса просто скрыта). */
    function getJson(url) {
      if (url === null) return Promise.resolve(null);
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = ctrl !== null ? window.setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT) : null;
      return fetch(url, ctrl !== null ? { signal: ctrl.signal } : undefined)
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; })
        .then(function (v) { if (timer !== null) window.clearTimeout(timer); return v; });
    }

    /**
     * Нормализация ответа api/dl-status: допускаем массив или объект-обёртку,
     * неизвестные поля игнорируем — движок может менять формат.
     * @returns {Array<{id: string, status: string, command: string, started: number|null}>}
     */
    function normalizeShells(json) {
      var list = null;
      if (Array.isArray(json)) list = json;
      else if (json && typeof json === 'object') {
        var keys = ['shells', 'items', 'data', 'result', 'commands'];
        for (var i = 0; i < keys.length; i++) {
          if (Array.isArray(json[keys[i]])) { list = json[keys[i]]; break; }
        }
      }
      if (list === null) return [];
      var out = [];
      for (var k = 0; k < list.length; k++) {
        var raw = list[k];
        if (!raw || typeof raw !== 'object') continue;
        var time = raw.time && typeof raw.time === 'object' ? raw.time : {};
        var id = typeof raw.id === 'string' ? raw.id : '';
        var status = typeof raw.status === 'string' ? raw.status : '';
        if (id === '' || status === '') continue;
        out.push({
          id: id,
          status: status,
          command: typeof raw.command === 'string' ? raw.command : '',
          started: typeof time.started === 'number' ? time.started : null,
        });
      }
      return out;
    }

    /**
     * Проценты из текста вывода загрузчика: последнее валидное «NN%».
     * Формат ответа не знаем точно — перебираем вероятные обёртки.
     * @returns {number|null}
     */
    function percentFromOutput(json) {
      var text = '';
      if (typeof json === 'string') text = json;
      else if (json && typeof json === 'object') {
        if (typeof json.output === 'string') text = json.output;
        else if (typeof json.text === 'string') text = json.text;
        else if (typeof json.content === 'string') text = json.content;
        else if (Array.isArray(json.lines)) text = json.lines.join('\n');
        else if (Array.isArray(json.content)) {
          var parts = [];
          for (var i = 0; i < json.content.length; i++) {
            var part = json.content[i];
            if (typeof part === 'string') parts.push(part);
            else if (part && typeof part.text === 'string') parts.push(part.text);
          }
          text = parts.join('\n');
        }
      }
      if (text === '') return null;
      var last = null;
      var re = /(\d{1,3}(?:\.\d+)?)\s*%/g;
      var m;
      while ((m = re.exec(text)) !== null) {
        var v = parseFloat(m[1]);
        if (v >= 0 && v <= 100) last = v;
      }
      return last;
    }

    /** «2м07с» из миллисекунд. */
    function fmtElapsed(ms) {
      var total = Math.max(0, Math.floor(ms / 1000));
      var h = Math.floor(total / 3600);
      var m = Math.floor((total % 3600) / 60);
      var s = total % 60;
      function two(n) { return (n < 10 ? '0' : '') + n; }
      if (h > 0) return h + 'ч' + two(m) + 'м';
      if (m > 0) return m + 'м' + two(s) + 'с';
      return s + 'с';
    }

    /** Первая строка команды, максимум 64 символа. */
    function shortCmd(command) {
      var one = String(command).replace(/\s+/g, ' ').trim();
      return one.length > 64 ? one.slice(0, 63) + '…' : one;
    }

    /**
     * Полоса загрузок: опрос движка + позиция над композером.
     * Показывается только в открытом чате при живых фоновых процессах.
     */
    function DlStrip() {
      var state = React.useState({ running: [], style: null });
      var cur = state[0], setCur = state[1];
      var seenAtRef = React.useRef({});  // id -> когда впервые увидели (для таймера)
      var pctRef = React.useRef({});     // id -> последние распознанные проценты

      React.useEffect(function () {
        var alive = true;

        var position = function () {
          var column = document.querySelector('[data-chat-flow]');
          if (column === null) return null; // чат закрыт
          var scroller = column.closest('[data-conversation-scroll]') || column.parentElement;
          if (scroller === null || scroller === undefined) return null;
          var rect = scroller.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return null;
          // Клуранс композера — с фрейма чата (как в bg-wait).
          var clearance = 0;
          var frame = column.parentElement !== null && column.parentElement.parentElement !== null
            ? column.parentElement.parentElement.parentElement : null;
          if (frame !== null) {
            var raw = getComputedStyle(frame).getPropertyValue('--dsh-composer-side-clearance');
            var n = parseFloat(raw);
            if (isFinite(n)) clearance = n;
          }
          var bottom = 96 + BOTTOM_OFFSET;
          var seat = document.querySelector('[data-composer-seat]');
          if (seat !== null) {
            var seatRect = seat.getBoundingClientRect();
            if (seatRect.top > 0 && seatRect.top < window.innerHeight) {
              bottom = window.innerHeight - seatRect.top + 8 + BOTTOM_OFFSET;
            }
          }
          return { left: Math.round(rect.left + 16 + clearance) + 'px', bottom: Math.round(bottom) + 'px' };
        };

        var poll = function () {
          getJson(apiUrl('dl-status')).then(function (json) {
            if (!alive) return;
            var all = normalizeShells(json);
            var running = [];
            for (var i = 0; i < all.length; i++) {
              if (all[i].status === 'running') running.push(all[i]);
            }
            // Память по исчезнувшим процессам чистим, чтобы не росла.
            var idsNow = {};
            for (var j = 0; j < all.length; j++) idsNow[all[j].id] = true;
            for (var key in seenAtRef.current) {
              if (!idsNow[key]) delete seenAtRef.current[key];
            }
            // Проценты: дозапрашиваем вывод по каждому запущенному (по цепочке).
            var chain = Promise.resolve();
            running.forEach(function (shell) {
              chain = chain.then(function () {
                if (!alive || !shell.id) return null;
                return getJson(apiUrl('dl-status/output?id=' + encodeURIComponent(shell.id))).then(function (out) {
                  if (!alive) return null;
                  var pct = percentFromOutput(out);
                  if (pct !== null) pctRef.current[shell.id] = pct;
                  return null;
                });
              });
            });
            chain.then(function () {
              if (!alive) return;
              // Обновляем всегда: таймер «висит» в выводе, перерисовка дешёвая.
              setCur({ running: running, style: position() });
            });
          });
        };

        poll();
        var timer = window.setInterval(poll, POLL_MS);
        window.addEventListener('resize', poll);
        return function () {
          alive = false;
          window.clearInterval(timer);
          window.removeEventListener('resize', poll);
        };
      }, []);

      if (cur.running.length === 0 || cur.style === null) return null;
      var now = Date.now();
      var rows = [];
      var shown = cur.running.slice(0, MAX_ROWS);
      for (var i = 0; i < shown.length; i++) {
        var shell = shown[i];
        if (seenAtRef.current[shell.id] === undefined) seenAtRef.current[shell.id] = now;
        var started = shell.started !== null ? shell.started : seenAtRef.current[shell.id];
        var elapsed = ' (' + fmtElapsed(now - started) + ')';
        var pct = pctRef.current[shell.id];
        var children = [
          React.createElement('span', {
            key: 'spin',
            style: { display: 'inline-block', animation: 'openharn-dl-status-spin 1.2s linear infinite', flex: 'none' },
            'aria-hidden': true,
          }, React.createElement('svg', {
            width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round',
          }, React.createElement('path', { d: 'M12 3a9 9 0 1 0 6.4 2.6' }))),
          React.createElement('span', { key: 'cmd', style: CMD }, '↓ ' + (shortCmd(shell.command) || 'фоновый процесс')),
          pct !== undefined ? React.createElement('span', { key: 'pct', style: DIM }, Math.round(pct) + '%') : null,
          pct !== undefined ? React.createElement('span', { key: 'bar', style: BAR_WRAP },
            React.createElement('span', { style: Object.assign({}, BAR, { width: Math.max(2, Math.round(pct)) + '%' }) })) : null,
          React.createElement('span', { key: 'time', style: DIM }, elapsed),
        ];
        rows.push(React.createElement('div', { key: shell.id, style: ROW }, children));
      }
      if (cur.running.length > MAX_ROWS) {
        rows.push(React.createElement('div', { key: 'more', style: Object.assign({}, ROW, DIM) },
          '… и ещё ' + (cur.running.length - MAX_ROWS)));
      }
      return React.createElement('div', { style: Object.assign({}, STRIP, cur.style) }, rows);
    }

    /**
     * Экспортируемый cordis-плагин: запись в list-слоте shell.overlay
     * (аддитивная — не затеняет чужие записи и не затеняется ими).
     */
    var plugin = {
      name: 'openharn-dl-status',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: 'openharn-dl-status' }, DlStrip);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});


