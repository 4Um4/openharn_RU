/**
 * Клиентская часть плагина openharn-bg-wait.
 *
 * Назначение: чип «⏳ Фоновая задача — ждём завершения» в зоне чата, пока
 * последний живой row чата — результат инструмента, ушедшего в фон
 * (генерация картинки и т.п.), и модель после него ещё ничего не написала.
 * Пауза после «надо ждать…» перестаёт выглядеть зависанием: чип видно, пока
 * движок не вставит уведомление о готовности, и чип исчезает, когда работа
 * продолжается (появляются новые строки чата) или юзер пишет сообщение.
 *
 * Реальность логов (проверено 20.12.2026): результат фоновой генерации несёт
 * только базу пути («will be saved as … with the extension of its real
 * format»), готовый файл появляется позже; авто-пробуждение работает — новые
 * шаги движок добавляет сам, внутри того же turn'а.
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-bg-wait',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    // Признак «инструмент ушёл в фон»: текст результата (мой формат JSON-
    // обёртки и обычный) — «started in the background» + «saved as».
    var BG_START = /started in the background/i;
    var BG_TAIL = /will be saved as\s+[^\n]+?\s+with the extension/i;
    var DENIED_STYLE_BG = document.createElement('style');
    DENIED_STYLE_BG.textContent =
      '@' + 'keyframes openharn-bg-wait-spin { to { transform: rotate(360deg); } }';
    document.head.appendChild(DENIED_STYLE_BG);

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

    /** Последняя живая строка чата (без скрытых) внутри колонки. */
    function lastVisibleRow(column) {
      var rows = column.querySelectorAll('[data-chat-flow-kind]:not([hidden]):not([hidden] *)');
      return rows.length === 0 ? null : rows[rows.length - 1];
    }

    /**
     * Ждёт ли чат фоновой задачи: последняя живая строка — результат
     * инструмента, ушедшего в фон, и модель после неё ещё не отвечала.
     * @returns {boolean}
     */
    function waitingForBackground() {
      var column = document.querySelector('[data-chat-flow]');
      if (column === null) return false; // чат закрыт
      var last = lastVisibleRow(column);
      if (last === null) return false;
      if (last.getAttribute('data-chat-flow-kind') !== 'assistant-step') return false;
      // Результат: проверяем весь текст строки (tool-строки несут его целиком).
      return BG_START.test(last.textContent || '') || BG_TAIL.test(last.textContent || '');
    }

    /**
     * Чип-индикатор: опрос 400мс (DOM-подход, как у кнопки «вверх») —
     * показывается только в открытом чате при ожидании фоновой задачи.
     */
    function WaitChip() {
      var state = React.useState({ visible: false, style: null });
      var cur = state[0], setCur = state[1];

      React.useEffect(function () {
        var update = function () {
          var column = document.querySelector('[data-chat-flow]');
          if (column === null) {
            setCur(function (prev) { return prev.visible === false ? prev : { visible: false, style: null }; });
            return;
          }
          var scroller = column.closest('[data-conversation-scroll]') || column.parentElement;
          if (scroller === null || scroller === undefined) return;
          var rect = scroller.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          // Клуранс композера — с фрейма чата (css.frame = родитель root).
          var clearance = 0;
          var frame = column.parentElement !== null && column.parentElement.parentElement !== null
            ? column.parentElement.parentElement.parentElement : null;
          if (frame !== null) {
            var raw = getComputedStyle(frame).getPropertyValue('--dsh-composer-side-clearance');
            var n = parseFloat(raw);
            if (isFinite(n)) clearance = n;
          }
          var bottom = 96;
          var seat = document.querySelector('[data-composer-seat]');
          if (seat !== null) {
            var seatRect = seat.getBoundingClientRect();
            if (seatRect.top > 0 && seatRect.top < window.innerHeight) {
              bottom = window.innerHeight - seatRect.top + 16;
            }
          }
          var style = {
            left: Math.round(rect.left + 16 + clearance) + 'px',
            bottom: Math.round(bottom) + 'px',
          };
          var visible = waitingForBackground();
          setCur(function (prev) {
            if (prev.visible === visible && prev.style !== null
              && prev.style.left === style.left && prev.style.bottom === style.bottom) return prev;
            return { visible: visible, style: style };
          });
        };
        update();
        var timer = window.setInterval(update, 400);
        window.addEventListener('resize', update);
        var seat = document.querySelector('[data-composer-seat]');
        var observer = typeof ResizeObserver === 'function' && seat !== null
          ? new ResizeObserver(update) : null;
        if (observer !== null) observer.observe(seat);
        return function () {
          window.clearInterval(timer);
          window.removeEventListener('resize', update);
          if (observer !== null) observer.disconnect();
        };
      }, []);

      if (!cur.visible || cur.style === null) return null;
      return React.createElement('div', { style: Object.assign({}, CHIP, cur.style) },
        React.createElement('span', { style: { display: 'inline-block', animation: 'openharn-bg-wait-spin 1.2s linear infinite' }, 'aria-hidden': true },
          React.createElement('svg', {
            width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round',
          }, React.createElement('path', { d: 'M12 3a9 9 0 1 0 6.4 2.6' })),
        ),
        'Фоновая задача: ждём завершения — ответ придёт сам',
      );
    }

    /**
     * Экспортируемый cordis-плагин: запись в list-слоте shell.overlay
     * (аддитивная — не затеняет чужие записи и не затеняется ими).
     */
    var plugin = {
      name: 'openharn-bg-wait',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: 'openharn-bg-wait' }, WaitChip);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
