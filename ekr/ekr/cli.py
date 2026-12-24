# path: ekr/ekr/cli.py
# Назначение: CLI EKR — build (индексация), query (контекст), mcp (stdio-сервер MCP 2.0), stats.
# Зависимости: stdlib (argparse, json, sys).
# Основные сущности: main

import argparse
import json
import os
import sys

# Самодостаточный запуск из любого cwd (MCP-движок стартует cli.py из своего каталога):
# пакет ekr ищем рядом с файлом, а не в текущей директории.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ekr.config import CONFIG
from ekr.indexer import build_index
from ekr.context_builder import build_context


def _require_root() -> bool:
    """Корень ENIGMA обязателен: без него работа невозможна — печатаем инструкцию."""
    import os as _os
    if CONFIG.enigma_root and _os.path.isdir(CONFIG.enigma_root):
        return True
    print("EKR: не задан корень проекта. Установи переменную окружения EKR_ENIGMA_ROOT "
          "на корень ENIGMA (папку с docs/ и backend/) и повтори.")
    return False


def _cmd_build(args: argparse.Namespace) -> int:
    if not _require_root():
        return 2
    idx = build_index(CONFIG, incremental=not args.full)
    print(f"Индекс построен: чанков={len(idx.chunks)} файлов={len(idx.file_fingerprints)} SHA={idx.head_sha}")
    return 0


def _cmd_query(args: argparse.Namespace) -> int:
    if not _require_root():
        return 2
    idx = build_index(CONFIG, incremental=not args.full)
    print(build_context(idx, args.query, CONFIG, budget_tokens=args.budget))
    return 0


def _cmd_stats(args: argparse.Namespace) -> int:
    if not _require_root():
        return 2
    idx = build_index(CONFIG, incremental=not args.full)
    by_kind: dict = {}
    for c in idx.chunks:
        by_kind[c.kind] = by_kind.get(c.kind, 0) + 1
    print(f"Чанков: {len(idx.chunks)}; файлов: {len(idx.file_fingerprints)}; SHA: {idx.head_sha}")
    for k, v in sorted(by_kind.items(), key=lambda x: -x[1]):
        print(f"  {k:12} {v}")
    return 0


def _cmd_history(args: argparse.Namespace) -> int:
    from ekr.history import history_search
    hits = history_search(args.query, CONFIG, top=args.limit)
    if not hits:
        print("Совпадений нет (или zstandard/сессии недоступны — см. README, раздел История).")
        return 0
    for h in hits:
        print(f"- [{h['when']}] {h['file']}\n  {h['snippet']}")
    return 0


def _cmd_trace(args: argparse.Namespace) -> int:
    from ekr.mutations import render_trace, trace_adr
    idx = build_index(CONFIG, incremental=not args.full)
    print(render_trace(trace_adr(idx, args.adr)))
    return 0


# ---------- MCP (stdio, JSON-RPC 2.0) ----------

MCP_TOOLS = [
    {
        "name": "ekr_search",
        "description": ("Поиск по архитектурным знаниям ENIGMA (документация, ADR, контракты, код, тесты). "
                        "Возвращает контекст с точными ссылками на файл:строки, статусом и слоем истины. "
                        "Используй перед изменениями в доменах will/memory/decision и перед правкой любых сервисов."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Поисковый запрос или ID (ADR-O-454, S435, GC-01)"},
                "budget_tokens": {"type": "integer", "description": "Лимит контекста", "default": 4000},
            },
            "required": ["query"],
        },
    },
    {
        "name": "ekr_history",
        "description": ("Поиск по истории сессий OpenHarn: как похожие задачи решались раньше "
                        "(верные решения, грабли, вердикты Мастера). Пути личных данных маскируются. "
                        "Используй, когда задача похожа на прошлую работу или ищешь причину прежнего бага."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Тема прошлой работы (рус/англ)"},
                "limit": {"type": "integer", "description": "Максимум сниппетов", "default": 5},
            },
            "required": ["query"],
        },
    },
    {
        "name": "ekr_trace",
        "description": ("Трассировка архитектурного решения: сессии-источники (S###), коммиты, документы, "
                        "статус из реестра атласа (включая «отменён → действует …»). "
                        "Используй, когда нужно происхождение решения или проверка его актуальности."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "adr": {"type": "string", "description": "Номер ADR (ADR-O-454, ADR-311)"},
            },
            "required": ["adr"],
        },
    },
]


def _mcp_loop() -> int:
    """Минимальный MCP-сервер поверх stdio: initialize, tools/list, tools/call(ekr_search)."""
    idx = None
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue
        method = msg.get("method", "")
        resp: dict = {"jsonrpc": "2.0", "id": msg.get("id")}
        if method == "initialize":
            resp["result"] = {"protocolVersion": "2024-11-05",
                              "capabilities": {"tools": {}},
                              "serverInfo": {"name": "enigma-ekr", "version": "0.1.0"}}
        elif method == "tools/list":
            resp["result"] = {"tools": MCP_TOOLS}
        elif method == "tools/call":
            params = msg.get("params", {})
            name = params.get("name")
            if name == "ekr_search":
                args = params.get("arguments", {})
                query = args.get("query", "")
                budget = int(args.get("budget_tokens", CONFIG.budget_tokens_default))
                if idx is None:
                    idx = build_index(CONFIG, incremental=True)
                text = build_context(idx, query, CONFIG, budget_tokens=budget)
                resp["result"] = {"content": [{"type": "text", "text": text}]}
            elif name == "ekr_history":
                args = params.get("arguments", {})
                from ekr.history import history_search
                hits = history_search(args.get("query", ""), CONFIG,
                                      top=int(args.get("limit", 5)))
                if hits:
                    lines = [f"- [{h['when']}] {h['file']}\n  {h['snippet']}" for h in hits]
                    text = "История сессий (пути маскированы):\n" + "\n".join(lines)
                else:
                    text = ("История сессий недоступна: zstandard не установлен "
                            "(venv EKR) или сессии не найдены/совпадений нет.")
                resp["result"] = {"content": [{"type": "text", "text": text}]}
            elif name == "ekr_trace":
                args = params.get("arguments", {})
                from ekr.mutations import render_trace, trace_adr
                if idx is None:
                    idx = build_index(CONFIG, incremental=True)
                text = render_trace(trace_adr(idx, args.get("adr", "")))
                resp["result"] = {"content": [{"type": "text", "text": text}]}
            else:
                resp["error"] = {"code": -32601, "message": f"unknown tool: {name}"}
        elif method.startswith("notifications/"):
            continue
        else:
            resp["error"] = {"code": -32601, "message": f"unknown method: {method}"}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


def main(argv: list) -> int:
    ap = argparse.ArgumentParser(prog="ekr", description="ENIGMA Knowledge Retrieval")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build"); b.add_argument("--full", action="store_true"); b.set_defaults(fn=_cmd_build)
    q = sub.add_parser("query"); q.add_argument("query"); q.add_argument("--budget", type=int, default=0)
    q.add_argument("--full", action="store_true"); q.set_defaults(fn=_cmd_query)
    s = sub.add_parser("stats"); s.add_argument("--full", action="store_true"); s.set_defaults(fn=_cmd_stats)
    h = sub.add_parser("history"); h.add_argument("query"); h.add_argument("--limit", type=int, default=5)
    h.set_defaults(fn=_cmd_history)
    tr = sub.add_parser("trace"); tr.add_argument("adr"); tr.add_argument("--full", action="store_true")
    tr.set_defaults(fn=_cmd_trace)
    sub.add_parser("mcp").set_defaults(fn=lambda a: _mcp_loop())
    args = ap.parse_args(argv)
    if args.cmd == "query" and args.budget:
        args.budget = args.budget
    else:
        args.budget = getattr(args, "budget", None) or CONFIG.budget_tokens_default
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
