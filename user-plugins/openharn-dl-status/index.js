/**
 * Серверная часть плагина openharn-dl-status.
 *
 * Назначение: отдать клиенту (полоса прогресса над композером) список
 * фоновых shell-процессов движка и их вывод. Сессионные процессы движка
 * НЕ видны в GET /api/shell (проверено экспериментом на клоне: там только
 * глобальные), поэтому состояние собираем из SSE-событий моста:
 *   shell.created / session.shell.started  -> процесс жив;
 *   shell.exited / session.shell.ended     -> завершён (держим 20 с).
 * Вывод процесса — прокси на GET /api/shell/{id}/output движка (bridge.client).
 *
 * Маршруты (через connection.fetch.register, как /api/file):
 *   GET /api/dl-status            -> { data: [shell...] }
 *   GET /api/dl-status/output?id= -> вывод процесса (как вернул движок)
 *
 * Всё только чтение: состояние в памяти процесса, ничего не пишет.
 */

export const name = 'openharn-dl-status';

/** connection — регистрация маршрутов; opencodeBridge — клиент движка. */
export const inject = ['connection', 'opencodeBridge'];

export function apply(ctx) {
  let bridge = null;
  try {
    bridge = ctx.get('opencodeBridge');
  } catch (error) {
    ctx?.log?.warn?.(`openharn-dl-status: bridge недоступен (${String(error).slice(0, 80)}) — полоса отключена`);
    return;
  }
  const client = bridge?.client;
  if (!client || typeof client.subscribe !== 'function') {
    ctx?.log?.warn?.('openharn-dl-status: bridge.client не найден — полоса отключена');
    return;
  }

  const KEEP_MS = 20000; // сколько показывать завершённый процесс
  const state = new Map(); // id -> {id, sessionID, command, status, exit, startedAt, exitedAt}

  const remember = (info, sessionID) => {
    if (!info || typeof info.id !== 'string' || info.id === '') return;
    const prev = state.get(info.id);
    state.set(info.id, {
      id: info.id,
      // Сессия процесса: из metadata (shell.created) или события (session.shell.*).
      // Глобальные (вне сессий) процессы не показываем в чатах вовсе.
      sessionID: (info.metadata && info.metadata.sessionID) || sessionID || prev?.sessionID || null,
      status: typeof info.status === 'string' ? info.status : 'running',
      command: typeof info.command === 'string' ? info.command : '',
      startedAt: prev?.startedAt ?? Date.now(),
      exit: prev?.exit,
      exitedAt: prev?.exitedAt ?? null,
    });
  };
  const finish = (info, exit) => {
    const id = info?.id ?? info?.shell?.id;
    if (typeof id !== 'string' || !state.has(id)) return;
    const item = state.get(id);
    item.status = 'exited';
    if (typeof exit === 'number') item.exit = exit;
    item.exitedAt = Date.now();
    setTimeout(() => state.delete(id), KEEP_MS);
  };

  const unsubscribe = client.subscribe((event) => {
    const type = event?.type;
    if (type === 'shell.created') remember(event.data?.info, event.data?.sessionID);
    else if (type === 'session.shell.started') remember(event.data?.shell, event.data?.sessionID);
    else if (type === 'shell.exited') finish(event.data, event.data?.exit);
    else if (type === 'session.shell.ended') finish(event.data?.shell, event.data?.shell?.exit);
  });

  ctx.effect(() => () => {
    try { unsubscribe?.(); } catch {}
  }, 'openharn-dl-status: unsubscribe');

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dl-status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      const now = Date.now();
      const list = [];
      for (const item of state.values()) {
        if (item.status === 'exited' && item.exitedAt !== null && now - item.exitedAt > KEEP_MS) {
          state.delete(item.id);
          continue;
        }
        list.push({
          id: item.id,
          sessionID: item.sessionID,
          status: item.status,
          command: item.command,
          exit: item.exit,
          startedAt: item.startedAt,
          exitedAt: item.exitedAt,
        });
      }
      return new Response(JSON.stringify({ data: list }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  }), 'openharn-dl-status: /api/dl-status');

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dl-status/output',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url);
      const id = url.searchParams.get('id');
      if (!id || !/^[A-Za-z0-9_\-]+$/.test(id)) {
        return new Response(JSON.stringify({ error: 'bad id' }), { status: 400 });
      }
      try {
        const data = await client.shellOutput(id);
        return new Response(JSON.stringify({ data: data ?? null }), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        return new Response(JSON.stringify({ error: String(error).slice(0, 120) }), { status: 502 });
      }
    },
  }), 'openharn-dl-status: /api/dl-status/output');
}
