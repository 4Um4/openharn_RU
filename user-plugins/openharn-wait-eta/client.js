/**
 * Клиентская часть плагина openharn-wait-eta.
 *
 * Назначение: чип внизу чата «⏳ ~1:50 (прошло 0:40)» — примерный остаток
 * ожидания с небольшим запасом, пока фоновая задача не завершена или модель
 * ещё не начала отвечать. Пауза перестаёт выглядеть зависанием.
 *
 * Оценка: история прошлых ожиданий в localStorage (кольцо 8 замеров на режим),
 * оценка = среднее × 1.2 (запас 20%); нет истории — дефолты: генерация ~90с,
 * ответ ~30с. Замер пишется, когда ожидание закончилось — прогноз уточняется.
 *
 * Два режима:
 *  - bg: последняя живая строка чата — результат инструмента, ушедшего в фон
 *    (маркеры «started in the background» / «will be saved as … extension»);
 *  - answer: последняя строка — сообщение пользователя, ответ ещё не пошёл.
 *
 * DOM-подход и стили — как у openharn-bg-wait (опрос 400мс, fixed-чип у
 * composer-зоны, сдвиг выше, чтобы чипы вставали столбиком).
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-wait-eta',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    var BG_START = /started in the background/i;
    var BG_TAIL = /will be saved as\s+[^\n]+?\s+with the extension/i;
    var POLL_MS = 400;
    var STORE_PREFIX = 'openharn-wait-eta.samples.';
    var RING_SIZE = 8;
    var RESERVE = 1.2; // небольшой запас к среднему
    var DEFAULTS = { bg: 90, answer: 30 }; // секунды, когда истории нет

    var CHIP = {
      position: 'fixed',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      padding: '7px 12px',
      borderRadius: 10,
      background: 'var(--dsw-alias-button-floating-fill, rgba(30, 32, 38, 0.92))',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      fontSize: 12,
      lineHeight: 1.35,
      boxShadow: 'var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.35))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      zIndex: 7,
      pointerEvents: 'none',
    };

    /** История замеров режима: кольцо последних RING_SIZE длительностей (мс). */
    function samplesOf(mode) {
      try {
        var raw = window.localStorage.getItem(STORE_PREFIX + mode);
        var list = raw === null ? [] : JSON.parse(raw);
        return Array.isArray(list) ? list.filter(function (n) { return typeof n === 'number' && n > 0; }) : [];
      } catch (e) { return []; }
    }

    function pushSample(mode, durationMs) {
      try {
        var list = samplesOf(mode);
        list.push(durationMs);
        while (list.length > RING_SIZE) list.shift();
        window.localStorage.setItem(STORE_PREFIX + mode, JSON.stringify(list));
      } catch (e) { /* нет localStorage — оценка останется на дефолтах */ }
    }

    /** Оценка ожидания режима (мс): среднее истории × запас, дефолт если пусто. */
    function etaOf(mode) {
      var list = samplesOf(mode);
      if (list.length === 0) return DEFAULTS[mode] * 1000;
      var sum = 0;
      for (var i = 0; i < list.length; i++) sum += list[i];
      return Math.max(10 * 1000, (sum / list.length) * RESERVE);
    }

    /** Последняя живая строка чата (без скрытых) внутри колонки. */
    function lastVisibleRow(column) {
      var rows = column.querySelectorAll('[data-chat-flow-kind]:not([hidden]):not([hidden] *)');
      return rows.length === 0 ? null : rows[rows.length - 1];
    }

    /**
     * Режим ожидания для открытого чата: 'bg' — фоновая задача, 'answer' —
     * ждём первый ответ модели после user-строки, null — ожидания нет.
     * @returns {'bg'|'answer'|null}
     */
    function waitMode() {
      var column = document.querySelector('[data-chat-flow]');
      if (column === null) return null; // чат закрыт
      var last = lastVisibleRow(column);
      if (last === null) return null;
      var kind = last.getAttribute('data-chat-flow-kind');
      if (kind === 'assistant-step') {
        var text = last.textContent || '';
        if (BG_START.test(text) || BG_TAIL.test(text)) return 'bg';
        return null;
      }
      if (kind === 'user') return 'answer';
      return null;
    }

    /** 65 -> «1:05»; 37 -> «0:37». */
    function mmss(totalSec) {
      var m = Math.floor(totalSec / 60);
      var s = Math.floor(totalSec % 60);
      return m + ':' + (s < 10 ? '0' : '') + s;
    }

    /**
     * Чип ETA: опрос 400мс; state — режим, старт ожидания, позиция.
     * Переход «ждём -> не ждём» (или смена режима) записывает замер в историю.
     */
    function WaitEtaChip() {
      var state = React.useState({ mode: null, since: 0, style: null });
      var cur = state[0], setCur = state[1];

      React.useEffect(function () {
        var update = function () {
          var mode = waitMode();
          var now = Date.now();
          var bottom = 96;
          var seat = document.querySelector('[data-composer-seat]');
          if (seat !== null) {
            var seatRect = seat.getBoundingClientRect();
            if (seatRect.top > 0 && seatRect.top < window.innerHeight) {
              bottom = window.innerHeight - seatRect.top + 16;
            }
          }
          // Выше чипа bg-wait (его высота ~32px) — чипы встают столбиком.
          var style = { left: '16px', bottom: Math.round(bottom + 40) + 'px' };
          setCur(function (prev) {
            if (prev.mode !== null && prev.mode !== mode) {
              // Ожидание закончилось (или сменился режим) — пишем замер.
              pushSample(prev.mode, now - prev.since);
            }
            var since = mode === prev.mode ? prev.since : now;
            return { mode: mode, since: since, style: style };
          });
        };
        update();
        var timer = window.setInterval(update, POLL_MS);
        window.addEventListener('resize', update);
        return function () {
          window.clearInterval(timer);
          window.removeEventListener('resize', update);
        };
      }, []);

      if (cur.mode === null || cur.style === null) return null;
      var etaSec = Math.round(etaOf(cur.mode) / 1000);
      var elapsedSec = Math.floor((Date.now() - cur.since) / 1000);
      var leftSec = etaSec - elapsedSec;
      var label = cur.mode === 'bg' ? 'Генерация' : 'Ответ';
      var text = leftSec > 0
        ? '⏳ ' + label + ': ~' + mmss(leftSec) + ' (прошло ' + mmss(elapsedSec) + ')'
        : '⏳ ' + label + ': дольше обычного (прошло ' + mmss(elapsedSec) + ')';
      return React.createElement('div', { style: Object.assign({}, CHIP, cur.style) }, text);
    }

    /**
     * Экспортируемый cordis-плагин: запись в list-слоте shell.overlay
     * (аддитивная — не затеняет чужие записи и не затеняется ими).
     */
    var plugin = {
      name: 'openharn-wait-eta',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: 'openharn-wait-eta' }, WaitEtaChip);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
