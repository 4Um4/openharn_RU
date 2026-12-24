# path: ekr/ekr/history.py
# Назначение: поиск по истории сессий OpenHarn (.dsh/sessions/*.jsonl.zstd) — «как это решалось раньше».
# Зависимости: stdlib + zstandard (опционально; при отсутствии — внятный отказ, EKR продолжает работать).
# Основные сущности: history_search, sanitize, _iter_session_texts
#
# Безопасность личных данных (требование Мастера 2026-12-24): все выдачи проходят
# через sanitize() — домашние пути и реальные дисковые пути маскируются; сниппеты
# обрезаются. Полученный текст предназначен для контекста агента, но безопасен
# и для копирования в публичные материалы.

import json
import os
import re
import time
from typing import Dict, Iterator, List, Tuple

from ekr.config import CONFIG, EkrConfig
from ekr.indexer import TOKEN_RE, stem_token

try:
    import zstandard  # type: ignore
except ImportError:
    zstandard = None  # type: ignore

# Маскирование личного: C:\Users\<имя>\... → ~/..., прочие дисковые пути → <DISK>
_USER_PATH_RE = re.compile(r"[A-Z]:\\Users\\[^\\/:*?\"<>|\r\n ]+", re.IGNORECASE)
_DISK_PATH_RE = re.compile(r"\b[A-Z]:\\[^\"'\r\n ]{2,}", re.IGNORECASE)
# Игровые данные/сейвы не выносим даже в маскированном виде
_NOISE_MARKS = ("password", "api_key", "authorization", "PLUSVIBE_API_KEY")


def sanitize(text: str) -> str:
    """Маскирует личные пути: пользовательские — в ~, остальные дисковые — в <DISK>."""
    text = _USER_PATH_RE.sub("~", text)
    text = _DISK_PATH_RE.sub("<DISK>", text)
    return text


def _session_files(cfg: EkrConfig) -> List[str]:
    """Файлы сессий, свежие первыми; лимит max_history_sessions (стоимость распаковки)."""
    root = cfg.dsh_sessions_dir
    if not cfg.enable_history or not os.path.isdir(root):
        return []
    files: List[Tuple[float, str]] = []
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            if fn.endswith(".jsonl.zstd"):
                p = os.path.join(dirpath, fn)
                try:
                    files.append((os.path.getmtime(p), p))
                except OSError:
                    continue
    files.sort(key=lambda x: -x[0])
    return [p for _mt, p in files[: cfg.max_history_sessions]]


def _iter_snippets(path: str, q_stems: List[str], ctx_chars: int = 220) -> Iterator[Tuple[float, str]]:
    """Строки сессии, содержащие любой из стемов запроса: (оценка, сниппет)."""
    if zstandard is None:
        return
    try:
        with open(path, "rb") as fh:
            dctx = zstandard.ZstdDecompressor()
            with dctx.stream_reader(fh) as reader:
                data = reader.read()
    except (OSError, zstandard.ZstdError):
        return
    text = data.decode("utf-8", errors="replace")
    low = text.lower()
    for q in q_stems:
        start = 0
        found_any = False
        while True:
            i = low.find(q, start)
            if i < 0:
                break
            found_any = True
            s = max(0, i - ctx_chars // 2)
            snippet = text[s: i + ctx_chars].replace("\\n", " ").replace("\n", " ")
            if not any(mark in snippet.lower() for mark in _NOISE_MARKS):
                yield (1.0, sanitize(snippet).strip())
            start = i + len(q)
            if found_any and start - i > 10 ** 9:  # pragma: no cover — защита от аномалии
                break
        if found_any:
            break  # один сниппет на файл на термин достаточно; дальше идут другие файлы


def history_search(query: str, cfg: EkrConfig = CONFIG, top: int = 5) -> List[Dict[str, str]]:
    """Поиск по истории сессий. Возвращает [{file, when, snippet}] c маскированными путями."""
    stems = list({stem_token(t) for t in TOKEN_RE.findall(query.lower()) if len(t) > 3})
    if not stems:
        return []
    results: List[Dict[str, str]] = []
    for p in _session_files(cfg):
        for _score, snippet in _iter_snippets(p, stems):
            results.append({
                "file": sanitize(os.path.basename(p)),
                "when": time.strftime("%Y-%m-%d", time.localtime(os.path.getmtime(p))),
                "snippet": snippet[:400],
            })
            if len(results) >= top:
                return results
    return results
