/**
 * Клиентская часть плагина openharn-ctx-meter.
 *
 * Вертикальная шкала справа: насколько текущий чат близок к порогу контекста.
 * Зоны: зелёный <200k, жёлтый 200k–800k, красный >=800k (порог авто-компакции);
 * полный масштаб — 1M токенов. Риски-засечки на 200k и 800k.
 *
 * Позиция: bottom-привязка (слот рендерится в контексте дока композера, где
 * top:50% от окна недоступен из-за transform-контейнера). Виджет ПЕРЕТАСКИВАЕТСЯ
 * мышью; позиция сохраняется в localStorage и восстанавливается. Двойной клик
 * по шкале возвращает её на место по умолчанию.
 *
 * Данные: ctx-tokens.json (пишет серверная часть), текущий чат — props.sessionId
 * (слот scope: session, как у dl-status).
 * Защитный стиль: любая ошибка — просто нет индикатора, чат не ломаем.
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-ctx-meter',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    var WARN = 200000;   // жёлтая зона (первый риск)
    var LIMIT = 800000;  // красная зона (второй риск, порог авто-компакции)
    var SCALE = 1000000; // полный объём шкалы: контекст модели до 1M
    var TRACK_H = 220;   // высота шкалы, px
    var POS_KEY = 'openharn.pos.ctx-meter';
    var DEFAULT_POS = { right: 24, bottom: 330 }; // над кнопками «вверх» и «Файлы»

    /** Сохранённая позиция виджета (localStorage) или дефолт. */
    function loadPos() {
      try {
        var raw = localStorage.getItem(POS_KEY);
        if (raw) {
          var p = JSON.parse(raw);
          if (p && typeof p.right === 'number' && typeof p.bottom === 'number') return p;
        }
      } catch (e) { /* нет хранилища — дефолт */ }
      return DEFAULT_POS;
    }

    var TRACK = {
      position: 'fixed',
      width: 10,
      height: TRACK_H,
      borderRadius: 6,
      background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.14))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45))',
      zIndex: 7,
      overflow: 'hidden',
      cursor: 'grab',
      userSelect: 'none',
    };
    var FILL_BASE = {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      borderRadius: 5,
      transition: 'height .5s ease, background .5s ease',
    };
    // Риски: горизонтальные засечки на 200k (20% шкалы) и 800k (80%)
    var MARK = {
      position: 'absolute',
      left: 0,
      right: 0,
      height: 2,
      background: 'rgba(255,255,255,.55)',
    };
    // Подписи рисков: приглушённые, слева от шкалы (bottom-привязка, как у шкалы)
    var MARK_LABEL_BASE = {
      position: 'fixed',
      fontSize: 8,
      lineHeight: 1,
      color: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      opacity: 0.75,
      zIndex: 7,
      userSelect: 'none',
      pointerEvents: 'none',
    };
    var LABEL = {
      position: 'fixed',
      width: 30,
      textAlign: 'center',
      fontSize: 9,
      lineHeight: 1.25,
      color: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      zIndex: 7,
      userSelect: 'none',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
    };

    function fmtK(n) {
      if (n === null || n === undefined) return '—';
      if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
      return Math.round(n / 1000) + 'k';
    }

    function zoneColor(total) {
      if (total >= LIMIT) return '#ef4444';
      if (total >= WARN) return '#facc15';
      return '#4ade80';
    }

    /** URL данных через маршрут-гейт (тот же приём, что у image-view/file-dock). */
    function dataUrl() {
      try {
        return new URL(
          'api/file?path=' + encodeURIComponent(
            'C:\\Users\\lipir\\.openharn\\ctx-tokens.json'
          ) + '&v=' + Date.now(),
          document.baseURI
        ).href;
      } catch (e) { return null; }
    }

    /**
     * Шкала: sessionId приходит в props (слот conversation.composer.dock
     * живёт в контексте конкретного чата — проверенный механизм dl-status).
     */
    function CtxMeter(props) {
      var sid = props && typeof props.sessionId === 'string' ? props.sessionId : null;
      var dataSt = React.useState({ total: null, input: null, cache: null, updated: null });
      var cur = dataSt[0], setCur = dataSt[1];
      var posSt = React.useState(loadPos);
      var pos = posSt[0], setPos = posSt[1];

      React.useEffect(function () {
        if (sid === null) return undefined;
        var stopped = false;
        var tick = function () {
          var url = dataUrl();
          if (url === null) return;
          fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
            if (stopped || data === null) return;
            var s = data.sessions && data.sessions[sid];
            if (!s) {
              setCur(function (prev) { return prev.total === null ? prev : { total: null, input: null, cache: null, updated: null }; });
              return;
            }
            setCur(function (prev) {
              if (prev.total === s.total && prev.updated === data.updated) return prev;
              return { total: s.total, input: s.input, cache: s.cache, updated: data.updated };
            });
          }).catch(function () { /* файл не готов — тихо */ });
        };
        tick();
        var timer = window.setInterval(tick, 3000);
        return function () { stopped = true; window.clearInterval(timer); };
      }, [sid]);

      /** Перетаскивание: движение мышью двигает шкалу, отпускание сохраняет. */
      var onMouseDown = function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        var startX = e.clientX, startY = e.clientY;
        var startPos = pos;
        var move = function (ev) {
          setPos({
            right: Math.max(0, Math.min(window.innerWidth - 60, startPos.right + (startX - ev.clientX))),
            bottom: Math.max(0, Math.min(window.innerHeight - 60, startPos.bottom + (startY - ev.clientY))),
          });
        };
        var up = function () {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          // Позиция уже в state; сохраним актуальную через функциональный set.
          setPos(function (p) {
            try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch (e) {}
            return p;
          });
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };

      /** Двойной клик — вернуть на место по умолчанию. */
      var onDoubleClick = function () {
        try { localStorage.removeItem(POS_KEY); } catch (e) {}
        setPos(DEFAULT_POS);
      };

      if (sid === null || cur.total === null) return null;

      var pct = Math.max(2, Math.min(100, (cur.total / SCALE) * 100));
      var color = zoneColor(cur.total);
      var when = cur.updated ? new Date(cur.updated).toLocaleTimeString() : '';
      var tip = 'Контекст: ' + fmtK(cur.total) + ' (вход ' + fmtK(cur.input)
        + ' + кэш ' + fmtK(cur.cache) + ')'
        + '\nПорог авто-компакции: ' + fmtK(LIMIT)
        + (when ? '\nОбновлено: ' + when : '')
        + '\nПеретащи мышью; двойной клик — вернуть на место.';

      var trackStyle = Object.assign({}, TRACK,
        { right: pos.right + 'px', bottom: pos.bottom + 'px' });
      var fill = Object.assign({}, FILL_BASE, { height: pct + '%', background: color });
      var mark200 = React.createElement('div', { style: Object.assign({}, MARK, { bottom: '20%' }) });
      var mark800 = React.createElement('div', { style: Object.assign({}, MARK, { bottom: '80%' }) });
      var labelStyle = Object.assign({}, LABEL,
        { right: (pos.right - 10) + 'px', bottom: (pos.bottom - 18) + 'px' });
      var label = React.createElement('div', { style: labelStyle }, fmtK(cur.total));
      var markLabel200 = React.createElement('div', {
        style: Object.assign({}, MARK_LABEL_BASE,
          { right: (pos.right + 14) + 'px', bottom: (pos.bottom + TRACK_H * 0.2 - 4) + 'px' }),
      }, '200k');
      var markLabel800 = React.createElement('div', {
        style: Object.assign({}, MARK_LABEL_BASE,
          { right: (pos.right + 14) + 'px', bottom: (pos.bottom + TRACK_H * 0.8 - 4) + 'px' }),
      }, '800k');
      var bar = React.createElement('div', {
        style: trackStyle, title: tip,
        onMouseDown: onMouseDown, onDoubleClick: onDoubleClick,
      }, React.createElement('div', { style: fill }), mark200, mark800);
      return React.createElement(React.Fragment, null, bar, markLabel200, markLabel800, label);
    }

    // ---------- Экспортируемый cordis-плагин ----------

    var plugin = {
      name: 'openharn-ctx-meter',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'openharn-ctx-meter', order: 40 },
            function (props) { return CtxMeter(props); }
          );
        });
      },
    };

    module.exports = plugin;
    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  },
});
