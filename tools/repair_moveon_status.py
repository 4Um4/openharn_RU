# -*- coding: utf-8 -*-
# path: D:\OpenHurn\openharn_RU\tools\repair_moveon_status.py
# Назначение: восстановление журналов dsh-сессий, сломанных статус-фиксом /moveon
#             (26–28.12.2026): тот добавлял assistant/message вне открытых
#             turn/step, из-за чего загрузчик падал
#             («assistant/message does not match an open turn and step»),
#             а чат показывал тёмный экран.
# Зависимости: python + zstandard (как у repair_all.py), node — для гейта
#              (запускается отдельно, см. check_artifact.mjs).
# Основные сущности: scan_session (эмуляция turn/step-трекера валидатора),
#              convert_offending (конвертация в штатную ignorable plugin-запись),
#              dry-run по умолчанию; правка только с --apply.
#
# Метод: события НЕ удаляются (журнал остаётся плотным), а конвертируются в
# штатный формат «ignorable plugin record» ({type: 'plugin:...', ignorable: true}
# без surfaceOp) — читатели его сохраняют и пропускают: он не входит ни в
# поверхность чата, ни в derived-историю LLM. Конвертируются только события
# нашей вины (message.source.provider == 'openharn'); чужие сломанные события —
# стоп-сигнал, они не трогаются.
#
# Запуск: python repair_moveon_status.py            # dry-run по всем сессиям
#         python repair_moveon_status.py --apply    # восстановить найденное

import argparse
import json
import os
import shutil
import sys
import time

HOME = os.path.expanduser('~')
SESSIONS = os.path.join(HOME, '.dsh', 'sessions')
TOOLSDIR = os.path.join(HOME, '.dsh', 'tools')
sys.path.insert(0, TOOLSDIR)
import repair_all  # noqa: E402  (эталонные decompress_frames / compress_frames)

PLUGIN_TYPE = 'plugin:openharn/moveon-status'
# Типы, которые валидатор требует держать внутри открытых turn/step
# (requireStep в dsh-session-format-v3-to-v4).
STEP_BOUND_TYPES = {'assistant/message', 'tool/result', 'developer/message'}


def source_provider(obj: dict) -> str:
    m = (obj.get('data') or {}).get('message') or {}
    src = m.get('source') or {}
    return src.get('provider') or ''


def scan_session(events: list[dict]) -> list[int]:
    """Индексы событий, нарушающие контракт «assistant/message внутри
    открытых turn/step» — точное условие requireStep валидатора."""
    turn = step = None
    offending: list[int] = []
    for i, ev in enumerate(events):
        t = ev.get('type')
        d = ev.get('data') or {}
        if t == 'turn/start':
            turn = d.get('turn')
            step = None
        elif t == 'step/start':
            turn = d.get('turn', turn)
            step = d.get('step')
        elif t == 'step/end':
            step = None
        elif t == 'turn/end':
            turn = step = None
        elif t in STEP_BOUND_TYPES:
            if turn is None or step is None or d.get('turn') != turn or d.get('step') != step:
                offending.append(i)
    return offending


def load_session(path: str):
    raw = open(path, 'rb').read()
    lines = repair_all.decompress_frames(raw)
    header = json.loads(lines[0])
    events = [json.loads(l) for l in lines[1:]]
    return header, events, lines


def dump_events(events: list[dict]) -> list[str]:
    return [json.dumps(e, ensure_ascii=False) for e in events]


def repair_file(path: str, apply_changes: bool) -> dict:
    report = {'path': path, 'offending': 0, 'converted': 0, 'skipped_foreign': 0, 'written': False, 'error': ''}
    try:
        header, events, _ = load_session(path)
    except Exception as e:  # неразбираемый журнал — не наша болезнь
        report['error'] = f'read/parse failed: {e}'
        return report

    bad = scan_session(events)
    report['offending'] = len(bad)
    if not bad:
        return report

    # Правим только события нашей вины; чужие — стоп-сигнал.
    for i in bad:
        if source_provider(events[i]) == 'openharn':
            continue
        report['skipped_foreign'] += 1
    if report['skipped_foreign']:
        report['error'] = 'есть сломанные события не от moveon — ручной разбор'
        return report

    if apply_changes:
        for i in bad:
            ev = events[i]
            ev['type'] = PLUGIN_TYPE
            ev['ignorable'] = True
            ev.pop('surfaceOp', None)  # не-surface событие не может нести surfaceOp
            report['converted'] += 1

        # Гейт плотности: seq не меняются, порядок сохраняется.
        for idx, ev in enumerate(events):
            if ev.get('seq') != idx:
                report['error'] = f'seq density broken at index {idx}'
                return report
        if scan_session(events):
            report['error'] = 'после конвертации offending остались'
            return report

        # Блокировка файла: OpenHarn не должен держать corrupt-сессию открытой.
        try:
            with open(path, 'r+b'):
                pass
        except OSError as e:
            report['error'] = f'файл занят (закрой OpenHarn): {e}'
            return report

        bak = path + '.bak-moveon-' + time.strftime('%Y%m%d-%H%M%S')
        shutil.copy2(path, bak)
        packed = repair_all.compress_frames([json.dumps(header, ensure_ascii=False)] + dump_events(events))
        tmp = path + '.tmp-repair'
        with open(tmp, 'wb') as f:
            f.write(packed)
        os.replace(tmp, path)

        # Контрольная перечитка.
        header2, events2, _ = load_session(path)
        if scan_session(events2):
            report['error'] = 'контрольная перечитка нашла offending'
            return report
        report['written'] = True
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--apply', action='store_true', help='выполнить восстановление (по умолчанию dry-run)')
    ap.add_argument('--session', default='', help='проверить только одну сессию (подстрока id)')
    args = ap.parse_args()

    found = 0
    for root, _dirs, files in os.walk(SESSIONS):
        for name in files:
            if name != 'session.v4.jsonl.zstd' or '.bak-' in root:
                continue
            path = os.path.join(root, name)
            if args.session and args.session not in path:
                continue
            r = repair_file(path, args.apply)
            if r['offending'] or r['error']:
                found += 1
                mark = 'FIXED' if r['written'] else ('ERROR' if r['error'] else 'FOUND')
                print(f"[{mark}] {os.path.basename(os.path.dirname(path))}")
                print(f"    offending: {r['offending']}, converted: {r['converted']}, foreign: {r['skipped_foreign']}")
                if r['error']:
                    print(f"    error: {r['error']}")
    if not found:
        print('Все журналы чисты: offending-событий не найдено.')
    return 0


if __name__ == '__main__':
    main()
