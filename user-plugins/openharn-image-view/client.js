/**
 * Клиентская часть плагина openharn-image-view.
 *
 * Назначение: показывать в чате OpenHarn картинки результатов генерации
 * (инструмент generate_image), иначе они доступны только как путь к файлу.
 *
 * РЕАЛЬНОСТЬ ЧАТОВ (проверено по логам 20.12.2026):
 *  - генерация вызывается через Code Mode: tool/call с name="tool" и
 *    args.code, содержащим tools.generate_image({...}); прямых вызовов
 *    с name="generate_image" не бывает, но keyed-view на оба имени дешевле;
 *  - генерация ФОНОВАЯ: результат в момент возврата говорит только базу пути
 *    («will be saved as <путь без расширения> with the extension of its real
 *    format»); готовый файл появляется позже с настоящим расширением, а
 *    уведомление «Saved image: …» в лог сессии не попадает.
 *
 * Поэтому превью:
 *  - извлекает полный путь или базу пути из текста результата
 *    («Saved image: …» / «saved as … with the extension») или из path-параметра
 *    вызова; относительный путь резолвит против cwd сессии;
 *  - для базы перебирает расширения (.png/.jpg/.jpeg/.webp/.gif) и повторяет
 *    попытки раз в 5 секунд, пока файл не появится (до ~10 минут);
 *  - рендерит <img> через маршрут api/file (любые абсолютные пути; без
 *    параметра v сервер сам делает 302 на версию файла);
 *  - вызовы, не являющиеся генерацией картинок, не трогает вовсе (null).
 *
 * Загружается системой клиентских модулей DSH (window.__ModuleLoader__).
 */
window.__ModuleLoader__.load({
  id: 'openharn-image-view',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    var React = require('react');

    var CARD = { marginTop: 6 };
    var IMG = {
      maxWidth: '100%',
      maxHeight: 440,
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
      display: 'block',
      cursor: 'zoom-in',
      background: 'var(--dsw-alias-bg-layer-1, transparent)'
    };
    var STATUS = { display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary, #888)', fontSize: 13, padding: '6px 0' };
    var ERR = { color: 'var(--dsw-alias-error, #d33)', fontSize: 13, whiteSpace: 'pre-wrap', padding: '6px 0' };

    var EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
    var RETRY_MS = 5000;          // пауза между кругами перебора расширений
    var MAX_ROUNDS = 120;         // ~10 минут ожидания появления файла

    /** Текстовый вывод результата инструмента (content[].type === 'text'). */
    function resultText(block) {
      if (!block || !Array.isArray(block.content)) return '';
      var parts = [];
      for (var i = 0; i < block.content.length; i++) {
        var part = block.content[i];
        if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      }
      return parts.join('\n');
    }

    function firstLine(text) {
      var i = text.indexOf('\n');
      return (i === -1 ? text : text.slice(0, i)).trim();
    }

    /** Является ли вызов генерацией картинки (Code Mode, прямой или по тексту результата). */
    function isImageGeneration(block, text) {
      var args = block && block.call && block.call.args;
      if (args && typeof args === 'object') {
        if (typeof args.prompt === 'string' || typeof args.path === 'string') return true;
        if (typeof args.code === 'string' && /tools\s*\.\s*generate_image\s*\(/.test(args.code)) return true;
      }
      if (block && block.call && block.call.name === 'generate_image') return true;
      // Текст результата генерации: задание запущено или файл сохранён.
      if (typeof text === 'string' && (/Saved image:/i.test(text) || /Image job .+started in the background/i.test(text))) return true;
      return false;
    }

    /**
     * Извлечь путь к картинке: полный (готовый файл) или базу (без расширения).
     * @returns {{ base: string, complete: boolean } | null}
     */
    function extractImagePath(block, text) {
      // Готовый файл из уведомления о завершении (полный путь с расширением).
      var m = text.match(/Saved image:\s*([^\n]+?)(?:\s*\(|\s*$)/m);
      if (m && m[1]) return { base: m[1].trim(), complete: true };
      // База пути из результата генерации (расширение появится позже).
      m = text.match(/saved as\s+([^\n]+?)\s+with the extension/i);
      if (m && m[1]) return { base: m[1].trim(), complete: false };
      // Аргументы прямого вызова generate_image.
      var args = block && block.call && block.call.args;
      if (args && typeof args.path === 'string' && args.path.trim() !== '') {
        var p = args.path.trim();
        var known = false;
        for (var i = 0; i < EXTENSIONS.length; i++) {
          if (p.toLowerCase().endsWith(EXTENSIONS[i])) { known = true; break; }
        }
        return { base: p, complete: known };
      }
      return null;
    }

    /** Абсолютный путь: относительный резолвим против cwd сессии. */
    function absolutePath(path, cwd) {
      if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('/')) return path;
      if (typeof cwd === 'string' && cwd !== '') {
        return cwd.replace(/[\\/]+$/, '') + '\\' + path.replace(/^[\\/]+/, '');
      }
      return path;
    }

    /** URL файла через шлюз (маршрут тот же, что у встроенного предпросмотра). */
    function fileUrl(path) {
      try {
        return new URL('api/file?path=' + encodeURIComponent(path), document.baseURI).href;
      } catch (e) {
        return null;
      }
    }

    /**
     * Картинка с «дозреванием»: файл может появиться позже (фоновая генерация),
     * поэтому URL перебирает расширения и повторяет круги раз в RETRY_MS.
     */
    function PreviewImage(props) {
      var candidates = props.candidates; // готовые URL-кандидаты в порядке пробы
      var state = React.useState({ attempt: 0, round: 0, failed: false });
      var cur = state[0], setCur = state[1];
      var timer = React.useRef(null);

      React.useEffect(function () {
        setCur({ attempt: 0, round: 0, failed: false });
        return function () { if (timer.current !== null) window.clearTimeout(timer.current); };
      }, [candidates.join('|')]);

      if (cur.failed) {
        return React.createElement('div', { style: STATUS },
          'Превью недоступно: файл не появился по ожидаемому пути.');
      }
      var onError = function () {
        setCur(function (prev) {
          var nextAttempt = prev.attempt + 1;
          if (nextAttempt < candidates.length) return { attempt: nextAttempt, round: prev.round, failed: false };
          var nextRound = prev.round + 1;
          if (nextRound >= MAX_ROUNDS) return { attempt: 0, round: nextRound, failed: true };
          if (timer.current !== null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(function () {
            setCur(function (p) { return { attempt: 0, round: p.round + 1, failed: false }; });
          }, RETRY_MS);
          return { attempt: 0, round: nextRound, failed: false };
        });
      };
      var bust = '&r=' + cur.round;
      return React.createElement('img', {
        src: candidates[cur.attempt] + bust,
        alt: 'Сгенерированное изображение',
        loading: 'lazy',
        decoding: 'async',
        referrerPolicy: 'no-referrer',
        style: IMG,
        onError: onError,
        onClick: props.openFile ? props.openFile : undefined
      });
    }

    function GenerateImageView(props) {
      var block = props && props.block;
      var resultTextValue = props.phase === 'result' ? resultText(block) : '';
      if (props.phase === 'preparing') return null;
      if (props.phase !== 'result' || !block) {
        // Старт генерации: показываем статус только для генераций.
        return isImageGeneration(block, '')
          ? React.createElement('div', { style: STATUS }, 'Генерация изображения…')
          : null;
      }
      if (block.isError) {
        return isImageGeneration(block, resultTextValue)
          ? React.createElement('div', { style: ERR }, firstLine(resultTextValue) || 'Ошибка генерации изображения')
          : null;
      }
      // Результат НЕ генерации картинки — не трогаем его карточку вовсе.
      if (!isImageGeneration(block, resultTextValue)) return null;
      var text = resultTextValue;
      var found = extractImagePath(block, text);
      if (!found) {
        return React.createElement('div', { style: STATUS }, firstLine(text) || '');
      }
      var base = absolutePath(found.base, props.cwd);
      var urls = [];
      if (found.complete) {
        var one = fileUrl(base);
        if (one) urls.push(one);
      } else {
        for (var i = 0; i < EXTENSIONS.length; i++) {
          var u = fileUrl(base + EXTENSIONS[i]);
          if (u) urls.push(u);
        }
      }
      if (urls.length === 0) return null;
      var open = props.openFile
        ? function () { props.openFile(found.complete ? base : base + '.png'); }
        : undefined;
      return React.createElement('div', { style: CARD },
        React.createElement(PreviewImage, { candidates: urls, openFile: open }));
    }

    /** Расширения-картинки (включая те, что DSH считает «бинарными»). */
    var IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.avif'];

    function isImagePath(path) {
      var lower = String(path || '').toLowerCase();
      for (var i = 0; i < IMAGE_EXTS.length; i++) {
        if (lower.slice(-IMAGE_EXTS[i].length) === IMAGE_EXTS[i]) return true;
      }
      return false;
    }

    /**
     * Превью картинки вместо «бинарный файл; изменения не могут быть показаны».
     * List-слот unpreviewable вызывается ровно когда встроенный предпросмотр
     * отказался (файл посчитан непоказываемым) — добавляем <img> через шлюз
     * api/file (props = fileOwner = { absolutePath }, формат по бандлу).
     */
    function BinaryImagePreview(props) {
      var path = props && props.absolutePath;
      if (!isImagePath(path)) return null;
      var url = fileUrl(path);
      if (url === null) return null;
      return React.createElement('div', { style: { padding: '8px 0' } },
        React.createElement('img', {
          src: url,
          alt: 'Предпросмотр изображения',
          loading: 'lazy',
          decoding: 'async',
          style: { maxWidth: '100%', maxHeight: 480, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', display: 'block', cursor: 'zoom-in' },
          onClick: function () { try { window.open(url, '_blank'); } catch (e) {} },
        })
      );
    }

    /**
     * Экспортируемый cordis-плагин: keyed-view для генераций картинок.
     * Ключ "tool" — вызовы через Code Mode (реальный случай чатов OpenHarn),
     * "generate_image" — прямой вызов инструмента; плюс превью картинки
     * в боковой панели там, где встроенный предпросмотр отказался.
     */
    var plugin = {
      name: 'openharn-image-view',
      inject: ['slots'],
      apply: function (ctx) {
        ctx.slots.inject('tool.call.toolview', function* () {
          yield ctx.slots.register({ name: 'tool.call.toolview', key: 'tool' }, GenerateImageView);
          yield ctx.slots.register({ name: 'tool.call.toolview', key: 'generate_image' }, GenerateImageView);
          // Code Mode opencode v2: инструмент называется "execute" (args.code
          // содержит tools.generate_image(...)) — без этого ключа карточка
          // генерации получает только встроенный fallback без превью.
          yield ctx.slots.register({ name: 'tool.call.toolview', key: 'execute' }, GenerateImageView);
        });
        ctx.slots.inject('sidebar.right.tab.document.unpreviewable', function () {
          return ctx.slots.register({ name: 'sidebar.right.tab.document.unpreviewable' }, BinaryImagePreview);
        });
      }
    };

    exports.inject = plugin.inject;
    exports.apply = plugin.apply;
    return module.exports;
  }
});
