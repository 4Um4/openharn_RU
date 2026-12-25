/**
 * Клиентская часть плагина openharn-assistant-jump.
 *
 * Назначение: кнопка «стрелка вверх» в чате OpenHarn — зеркальный аналог
 * штатной кнопки «вниз» (returnToBottom). Каждый клик листает чат к НАЧАЛУ
 * предыдущего ответа ассистента (ЛЛМ), пропуская длинные сообщения
 * пользователя. Серия быстрых кликов = на N ответов выше.
 *
 * Как работает:
 *  - регистрируется в list-слоте shell.overlay (аддитивно, не мешает другим);
 *  - кнопка позиционируется над штатной кнопкой «вниз» (fixed, координаты
 *    берутся из DOM: скроллпорт чата и сид композера);
 *  - клик: находит колонку чата [data-chat-flow], выбирает владельца
 *    прокрутки (внешний [data-conversation-scroll] или внутренний список),
 *    ищет последнюю строку-ответ ассистента [data-chat-flow-kind=
 *    "assistant-step"], чей верх выше линии чтения (гистерезис 40px, чтобы
 *    повторные клики шли дальше вверх), и выравнивает её начало к верху
 *    скроллпорта (отступ 24px — как штатная навигация по тирам);
 *  - строка внутри свёрнутой группы шагов заменяется самой группой
 *    (её верх достоверен, а член группы скрыт прокруткой);
 *  - программная прокрутка атрибутируется системой чтения как движение
 *    читателя и корректно снимает режим «следования хвосту»;
 *  - отказ информативный: причина показывается в подсказке у кнопки
 *    (чат закрыт / ответов нет / выше ответов нет).
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-assistant-jump',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    // --- Константы поведения (сверены с use-chat-viewport.ts DSH) ---
    // Ассистентские строки носят kind "assistant-step" (реестр рендереров
    // register-node-renderers.ts); kind "assistant" не существует.
    var ASSISTANT_ROWS = '[data-chat-flow-kind="assistant-step"]:not([hidden]):not([hidden] *)';
    var ALIGN_INSET = 24;   // отступ строки от верха скроллпорта при приземлении
    var READ_LINE = 28;     // линия чтения: ниже верха скроллпорта
    var GYSTERESIS = 40;    // цель ищется минимум на столько выше линии чтения

    // --- Стили кнопки: зеркальная копия .toBottom из ChatView.module.css ---
    var BTN = {
      position: 'fixed',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 34,
      height: 34,
      padding: 0,
      border: 0,
      borderRadius: 100,
      color: 'var(--dsw-alias-label-primary, #ddd)',
      background: 'var(--dsw-alias-button-floating-fill, rgba(30, 32, 38, 0.92))',
      boxShadow: 'var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.35))',
      cursor: 'pointer',
      zIndex: 8,
      transition: 'background 120ms ease',
    };
    var BTN_HOVER_BG = 'var(--dsw-alias-button-floating-hover, rgba(48, 52, 62, 0.95))';
    var DENIED_KEYFRAMES = 'openharn-assistant-jump-denied';
    var DENIED_STYLE = document.createElement('style');
    DENIED_STYLE.textContent =
      '@' + 'keyframes ' + DENIED_KEYFRAMES + ' { 0%,100% { transform: translateX(0); } ' +
      '25% { transform: translateX(-2px); } 75% { transform: translateX(2px); } }' +
      '.openharn-assistant-jump-denied { animation: ' + DENIED_KEYFRAMES + ' 220ms ease 2; }';
    document.head.appendChild(DENIED_STYLE);

    var TOAST = {
      position: 'fixed',
      maxWidth: 260,
      padding: '8px 12px',
      borderRadius: 10,
      background: 'var(--dsw-alias-button-floating-fill, rgba(30, 32, 38, 0.96))',
      color: 'var(--dsw-alias-label-primary, #e5e7eb)',
      fontSize: 12,
      lineHeight: 1.4,
      boxShadow: 'var(--dsw-elevation-panel, 0 2px 12px rgba(0, 0, 0, 0.35))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      pointerEvents: 'none',
      zIndex: 9,
    };

    /** Иконка: шеврон вверх (outline), в стиле IconChevronDownOutlineRegular. */
    function ChevronUp() {
      return React.createElement('svg', {
        width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      }, React.createElement('path', { d: 'M5 14.5 L12 7.5 L19 14.5' }));
    }

    /** Колонка открытого чата, null когда чат закрыт. */
    function chatColumn() {
      return document.querySelector('[data-chat-flow]');
    }

    /**
     * Владелец прокрутки: внешний [data-conversation-scroll] (по комментарию
     * ChatView он владеет скроллом, когда присутствует), иначе внутренний список.
     */
    function findScroller(column) {
      var outer = column.closest('[data-conversation-scroll]');
      if (outer !== null && outer !== undefined) return outer;
      return column.parentElement;
    }

    /**
     * Достоверная цель для строки-ответа. Внутри сворачиваемой группы шагов
     * (у неё нет атрибута data-group-expanded-mode) члены могут быть обрезаны
     * внутренним скроллом или сжаты закрытым телом — их rect недостоверен,
     * поэтому цель заменяется самой группой (её верх — заголовок группы).
     * Вне групп и в плоских (flat) группах строка достоверна.
     */
    function targetOf(el) {
      var group = el.closest('[data-chat-group-key]');
      if (group === null || group === undefined) return el;
      if (group.hasAttribute('data-group-expanded-mode')) return el;
      return group;
    }

    /**
     * Цели-ответы ассистента сверху вниз: строки assistant-step; строка внутри
     * сворачиваемой группы заменяется самой группой.
     */
    function assistantTargets(column) {
      var nodes = column.querySelectorAll(ASSISTANT_ROWS);
      var byElement = new Map();
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (el.offsetParent === null) continue; // display:none (свёрнутые ветки)
        var rect = el.getBoundingClientRect();
        if (rect.height <= 0 || rect.width <= 0) continue;
        var target = targetOf(el);
        if (byElement.has(target)) continue;
        var top = target.getBoundingClientRect().top;
        byElement.set(target, { el: target, top: top });
      }
      var rows = [...byElement.values()];
      rows.sort(function (a, b) { return a.top - b.top; }); // сверху вниз
      return rows;
    }

    /**
     * Прыжок к предыдущему ответу ассистента относительно линии чтения.
     * @returns {string|boolean} строка-причина отказа или true при прыжке.
     */
    function jumpToPreviousAssistant() {
      var column = chatColumn();
      if (column === null) return 'Чат закрыт';
      var scroller = findScroller(column);
      if (scroller === null || scroller === undefined) return 'Скроллпорт не найден';
      var rect = scroller.getBoundingClientRect();
      var line = rect.top + READ_LINE;
      var rows = assistantTargets(column);
      if (rows.length === 0) return 'В этом чате нет ответов ассистента';
      var target = null;
      for (var i = rows.length - 1; i >= 0; i--) {
        if (rows[i].top < line - GYSTERESIS) { target = rows[i]; break; }
      }
      if (target === null) return 'Выше ответов ассистента больше нет';
      // Выравнивание как в align() DSH: верх строки на ALIGN_INSET ниже верха скроллпорта.
      var delta = (target.top - rect.top) - ALIGN_INSET;
      var max = scroller.scrollHeight - scroller.clientHeight;
      var top = Math.max(0, Math.min(max, scroller.scrollTop + delta));
      var reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      scroller.scrollTo({ top: top, behavior: reduce ? 'auto' : 'smooth' });
      return true;
    }

    /**
     * Геометрия кнопки: над штатной кнопкой «вниз» (низ кнопки «вниз» — 16px
     * над сидом композера, высота 34; зазор 8). Край чата + боковой клуйранс.
     * @returns {object|null} стиль, null — чата нет на экране.
     */
    function computeStyle() {
      var column = chatColumn();
      if (column === null) return null;
      var scroller = findScroller(column);
      if (scroller === null || scroller === undefined) return null;
      var sRect = scroller.getBoundingClientRect();
      if (sRect.width <= 0 || sRect.height <= 0) return null;
      // Клуранс композера из переменной на фрейме чата (css.frame = родитель root).
      var clearance = 0;
      var frame = column.parentElement !== null && column.parentElement.parentElement !== null
        ? column.parentElement.parentElement.parentElement : null;
      if (frame !== null) {
        var raw = getComputedStyle(frame).getPropertyValue('--dsh-composer-side-clearance');
        var n = parseFloat(raw);
        if (isFinite(n)) clearance = n;
      }
      var bottom = 96; // запасной вариант, если сид композера не найден
      var seat = document.querySelector('[data-composer-seat]');
      if (seat !== null) {
        var seatRect = seat.getBoundingClientRect();
        if (seatRect.top > 0 && seatRect.top < window.innerHeight) {
          bottom = window.innerHeight - seatRect.top + 16 + 34 + 8;
        }
      }
      var right = Math.max(8, window.innerWidth - sRect.right + clearance + 16);
      return { right: Math.round(right) + 'px', bottom: Math.round(bottom) + 'px' };
    }

    /** Равны ли два стиля по содержимому (чтобы не перерисовывать зря). */
    function sameStyle(a, b) {
      if (a === null || b === null) return a === b;
      return a.right === b.right && a.bottom === b.bottom;
    }

    // --- Перетаскивание кнопки мышью (RU 26.12.2026) ---
    // Позиция хранится в localStorage; пока она задана, автоматический расчёт
    // от композера не применяется. Двойной клик возвращает авто-позицию.
    var POS_KEY = 'openharn.pos.assistant-jump';
    function loadSavedPos() {
      try {
        var raw = localStorage.getItem(POS_KEY);
        if (raw) {
          var p = JSON.parse(raw);
          if (p && typeof p.right === 'number' && typeof p.bottom === 'number') return p;
        }
      } catch (e) { /* нет хранилища — авто-позиция */ }
      return null;
    }

    /**
     * Кнопка-оверлей: следит за открытым чатом (опрос 500мс + resize + рост
     * композера) и обновляет свою фиксированную позицию. Отказ прыжка
     * показывается подсказкой рядом с кнопкой.
     */
    function JumpButton(props) {
      var state = React.useState({ style: null, denied: false, note: '' });
      var styleState = state[0], setState = state[1];
      var posSt = React.useState(loadSavedPos);
      var savedPos = posSt[0], setSavedPos = posSt[1];
      var noteTimer = React.useRef(null);
      var deniedTimer = React.useRef(null);
      var draggedAt = React.useRef(0); // время последнего drag — подавляет клик

      React.useEffect(function () {
        var update = function () {
          var next = computeStyle();
          setState(function (prev) {
            if (sameStyle(prev.style, next)) return prev;
            return { style: next, denied: prev.denied, note: prev.note };
          });
        };
        update();
        var timer = window.setInterval(update, 500);
        window.addEventListener('resize', update);
        var seat = document.querySelector('[data-composer-seat]');
        var observer = typeof ResizeObserver === 'function' && seat !== null
          ? new ResizeObserver(update) : null;
        if (observer !== null) observer.observe(seat);
        return function () {
          window.clearInterval(timer);
          window.removeEventListener('resize', update);
          if (observer !== null) observer.disconnect();
          if (noteTimer.current !== null) window.clearTimeout(noteTimer.current);
          if (deniedTimer.current !== null) window.clearTimeout(deniedTimer.current);
        };
      }, []);

      var showNote = function (text) {
        setState(function (prev) { return { style: prev.style, denied: true, note: text }; });
        if (noteTimer.current !== null) window.clearTimeout(noteTimer.current);
        if (deniedTimer.current !== null) window.clearTimeout(deniedTimer.current);
        deniedTimer.current = window.setTimeout(function () {
          setState(function (prev) { return { style: prev.style, denied: false, note: prev.note }; });
        }, 480);
        noteTimer.current = window.setTimeout(function () {
          setState(function (prev) { return { style: prev.style, denied: false, note: '' }; });
        }, 3000);
      };

      var onClick = function () {
        // После перетаскивания клик не прыгает (иначе drag завершался прыжком).
        if (Date.now() - draggedAt.current < 250) return;
        var result = jumpToPreviousAssistant();
        if (result === true) return;
        showNote(result);
      };

      /** Drag мышью: двигает кнопку, отпускание сохраняет позицию. */
      var onMouseDown = function (e) {
        if (e.button !== 0) return;
        var startX = e.clientX, startY = e.clientY;
        var base = savedPos !== null ? savedPos : (function () {
          var s = styleState.style;
          if (s === null) return { right: 24, bottom: 160 };
          return {
            right: parseFloat(s.right) || 0,
            bottom: parseFloat(s.bottom) || 0,
          };
        })();
        var moved = false;
        var move = function (ev) {
          var dx = ev.clientX - startX, dy = ev.clientY - startY;
          if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
          moved = true;
          draggedAt.current = Date.now();
          e.preventDefault && e.preventDefault();
          setSavedPos({
            right: Math.max(0, Math.min(window.innerWidth - 40, base.right - dx)),
            bottom: Math.max(0, Math.min(window.innerHeight - 40, base.bottom - dy)),
          });
        };
        var up = function () {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          if (moved) {
            setSavedPos(function (p) {
              try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch (e2) {}
              return p;
            });
          }
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };

      /** Двойной клик — вернуть авто-позицию (от композера). */
      var onDoubleClick = function () {
        try { localStorage.removeItem(POS_KEY); } catch (e2) {}
        setSavedPos(null);
      };

      if (styleState.style === null && savedPos === null) return null;
      var effectiveStyle = savedPos !== null
        ? { right: savedPos.right + 'px', bottom: savedPos.bottom + 'px' }
        : styleState.style;
      var button = React.createElement('button', {
        type: 'button',
        className: styleState.denied ? 'openharn-assistant-jump-denied' : undefined,
        style: Object.assign({}, BTN, effectiveStyle),
        title: 'К предыдущему ответу ассистента (можно перетащить; двойной клик — вернуть на место)',
        'aria-label': 'К предыдущему ответу ассистента',
        onMouseEnter: function (e) { e.currentTarget.style.background = BTN_HOVER_BG; },
        onMouseLeave: function (e) { e.currentTarget.style.background = BTN.background; },
        onMouseDown: onMouseDown,
        onDoubleClick: onDoubleClick,
        onClick: onClick,
      }, React.createElement(ChevronUp));
      if (styleState.note === '') return button;
      // Подсказка с причиной отказа — левее кнопки, на одной с ней высоте.
      var note = React.createElement('div', {
        style: Object.assign({}, TOAST, effectiveStyle, {
          right: 'calc(' + effectiveStyle.right + ' + 42px)',
          alignSelf: 'center',
        }),
      }, styleState.note);
      // Оба элемента фиксированы; возвращаем их фрагментом.
      return React.createElement(React.Fragment, null, button, note);
    }

    /**
     * Экспортируемый cordis-плагин: запись в list-слоте shell.overlay
     * (аддитивная — не затеняет чужие записи и не затеняется ими).
     */
    var plugin = {
      name: 'openharn-assistant-jump',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: 'openharn-assistant-jump' }, JumpButton);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
