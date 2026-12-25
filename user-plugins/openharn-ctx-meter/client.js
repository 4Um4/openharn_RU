/**
 * Клиентская часть плагина openharn-ctx-meter.
 *
 * Вертикальная шкала справа от чата: насколько текущий чат близок к порогу
 * контекста. Зоны: зелёный <200k, жёлтый 200k–800k, красный >=800k
 * (порог авто-компакции). Данные: ctx-tokens.json (пишет серверная часть),
 * текущий чат — props.sessionId (слот scope: session, как у dl-status).
 *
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
    var TRACK_RIGHT = 24; // отступ от правого края: не залезаем на полосу прокрутки и миникарту DSH

    var TRACK = {
      position: 'fixed',
      right: TRACK_RIGHT,
      top: '50%',
      transform: 'translateY(-50%)',
      width: 10,
      height: TRACK_H,
      borderRadius: 6,
      background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.08))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      zIndex: 7,
      overflow: 'hidden',
      cursor: 'default',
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
      background: 'rgba(255,255,255,.5)',
    };
    // Подписи рисков: приглушённые, слева от шкалы; вертикаль = центр ± (TRACK_H/2 - доля*TRACK_H)
    var MARK_LABEL_BASE = {
      position: 'fixed',
      right: TRACK_RIGHT + 14,
      fontSize: 8,
      lineHeight: 1,
      color: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      opacity: 0.7,
      zIndex: 7,
      userSelect: 'none',
    };
    var MARK_LABEL_200 = Object.assign({}, MARK_LABEL_BASE,
      { top: 'calc(50% + ' + (TRACK_H / 2 - 0.2 * TRACK_H - 4) + 'px)' });
    var MARK_LABEL_800 = Object.assign({}, MARK_LABEL_BASE,
      { top: 'calc(50% - ' + (TRACK_H / 2 - 0.8 * TRACK_H + 4) + 'px)' });
    var LABEL = {
      position: 'fixed',
      right: TRACK_RIGHT - 8,
      top: 'calc(50% + ' + (TRACK_H / 2 + 8) + 'px)',
      width: 26,
      textAlign: 'center',
      fontSize: 9,
      lineHeight: 1.25,
      color: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      zIndex: 7,
      userSelect: 'none',
      whiteSpace: 'nowrap',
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
      var st = React.useState({ total: null, input: null, cache: null, updated: null });
      var cur = st[0], setCur = st[1];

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

      if (sid === null || cur.total === null) return null;

      var pct = Math.max(2, Math.min(100, (cur.total / SCALE) * 100));
      var color = zoneColor(cur.total);
      var when = cur.updated ? new Date(cur.updated).toLocaleTimeString() : '';
      var tip = 'Контекст: ' + fmtK(cur.total) + ' (вход ' + fmtK(cur.input)
        + ' + кэш ' + fmtK(cur.cache) + ')'
        + '\nПорог авто-компакции: ' + fmtK(LIMIT)
        + (when ? '\nОбновлено: ' + when : '');

      var fill = Object.assign({}, FILL_BASE, { height: pct + '%', background: color });
      // Риски 200k и 800k поверх заливки: bottom 20% и 80% шкалы
      var mark200 = React.createElement('div', { style: Object.assign({}, MARK, { bottom: '20%' }) });
      var mark800 = React.createElement('div', { style: Object.assign({}, MARK, { bottom: '80%' }) });
      var markLabel200 = React.createElement('div', { style: MARK_LABEL_200 }, '200k');
      var markLabel800 = React.createElement('div', { style: MARK_LABEL_800 }, '800k');
      var label = React.createElement('div', { style: LABEL }, fmtK(cur.total));
      var bar = React.createElement('div', { style: TRACK, title: tip },
        React.createElement('div', { style: fill }), mark200, mark800);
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
