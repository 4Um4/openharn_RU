# Сборщик токенов контекста для openharn-ctx-meter.
# Вечный цикл (шаг 5с): мэппинг DSH-чатов -> движковых сессий, из движковой
# SQLite берём последний УСПЕШНЫЙ assistant-ход (tokens.input + cache.read =
# фактический размер контекста запроса) и пишем ctx-tokens.json.
# Замечание: ходы без usage (прерванные) пропускаются - берётся предыдущий.
import sqlite3
import json
import os
import time

HOME = os.path.expanduser('~')
DB = os.path.join(HOME, '.openharn', 'opencode-data', 'opencode', 'opencode.db')
MAP = os.path.join(HOME, '.openharn', 'opencode-sessions.json')
OUT = os.path.join(HOME, '.openharn', 'ctx-tokens.json')

SQL = (
    "SELECT json_extract(data,'$.tokens.input'), "
    "json_extract(data,'$.tokens.cache.read') "
    "FROM session_message WHERE session_id=? AND type='assistant' "
    "AND json_extract(data,'$.tokens.input') IS NOT NULL "
    "ORDER BY seq DESC LIMIT 1"
)


def write_out(sessions, err=None):
    payload = {'updated': int(time.time() * 1000), 'sessions': sessions}
    if err:
        payload['error'] = str(err)[:200]
    tmp = OUT + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(payload, f)
    os.replace(tmp, OUT)


def main():
    while True:
        sessions = {}
        err = None
        try:
            with open(MAP, encoding='utf-8') as f:
                mapping = json.load(f)
            con = sqlite3.connect('file:' + DB.replace('\\', '/') + '?mode=ro', uri=True)
            cur = con.cursor()
            for dsh_id, entry in mapping.items():
                ses = entry.get('opencodeSessionID') if isinstance(entry, dict) else None
                if not ses:
                    continue
                try:
                    cur.execute(SQL, (ses,))
                    row = cur.fetchone()
                except Exception:
                    row = None
                if row and row[0] is not None:
                    inp = int(row[0] or 0)
                    cache = int(row[1] or 0)
                    rec = {
                        'input': inp,
                        'cache': cache,
                        'total': inp + cache,
                    }
                    sessions[dsh_id] = rec
                    # Алиас по движковому id: клиент приходит и с DSH-id,
                    # и с ses_... (props.sessionId) — оба формата должны биться.
                    if ses and ses != dsh_id:
                        sessions[ses] = rec
            con.close()
        except Exception as e:
            err = e
        write_out(sessions, err)
        time.sleep(5)


if __name__ == '__main__':
    main()
