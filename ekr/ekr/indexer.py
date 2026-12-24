# path: ekr/ekr/indexer.py
# Назначение: Repository Indexer — построение корпуса чанков из ENIGMA (md/yaml/py), кэш с mtime+git SHA.
# Зависимости: stdlib (os, re, json, subprocess, time, hashlib).
# Основные сущности: Chunk, Index, build_index, walk_files

import json
import os
import re
import subprocess
import time
from typing import Dict, List, Optional, Tuple

from ekr.config import EkrConfig, CONFIG
from ekr.doc_meta import parse_meta, ChunkMeta

TOKEN_RE = re.compile(r"[A-Za-zА-Яа-яЁё0-9_]{2,}")
HEAD_RE = re.compile(r"^(#{1,6})\s+(.*)$")
PY_DEF_RE = re.compile(r"^(?:class|def|async def)\s+(\w+)|^(\w+) =")
YAML_KEY_RE = re.compile(r"^(\w[\w\-]*):\s*$")

# Морфология: pymorphy3 (требование ПРОТОКОЛА §7) с fallback на суффиксный стеммер,
# если пакет недоступен (запуск системным python без venv).
try:
    import pymorphy3 as _pymorphy3  # type: ignore
    _morph = _pymorphy3.MorphAnalyzer()
    _lemma_cache: Dict[str, str] = {}
except OSError:  # noqa: F841 — отсутствие словарей трактуется как отсутствие пакета
    _morph = None
    _lemma_cache = {}
except ImportError:
    _morph = None
    _lemma_cache = {}

RU_SUFFIXES = ("ами", "ями", "иях", "ьях", "ений", "аний", "ований", "ости", "естства", "ция", "ции",
               "ов", "ев", "ий", "ые", "ой", "ая", "ое", "ые", "ую", "ем", "ом", "ах", "ях", "ей",
               "ы", "и", "а", "у", "е", "о", "ь", "ю", "я")
EN_SUFFIXES = ("ing", "tion", "ness", "ment", "ers", "ed", "es", "s")


def stem_token(t: str) -> str:
    """Лемма токена: pymorphy3 для кириллицы (кэш по уникальным токенам),
    суффиксный стеммер для латиницы, fallback-стеммер если pymorphy3 не установлен."""
    low = t.lower()
    if low.isascii():
        for suf in EN_SUFFIXES:
            if low.endswith(suf) and len(low) - len(suf) >= 4:
                return low[: len(low) - len(suf)]
        return low
    if _morph is not None:
        hit = _lemma_cache.get(low)
        if hit is None:
            hit = _morph.parse(low)[0].normal_form
            _lemma_cache[low] = hit
        return hit
    for suf in RU_SUFFIXES:
        if low.endswith(suf) and len(low) - len(suf) >= 4:
            return low[: len(low) - len(suf)]
    return low


class Chunk:
    """Минимальная единица знания: путь, строки, заголовок, текст, токены, мета."""

    __slots__ = ("path", "line_start", "line_end", "heading", "text", "tokens", "meta", "kind")

    def __init__(self, path: str, line_start: int, line_end: int, heading: str,
                 text: str, kind: str, meta: Optional[ChunkMeta] = None) -> None:
        self.path, self.line_start, self.line_end = path, line_start, line_end
        self.heading, self.text, self.kind = heading, text, kind
        raw = [t.lower() for t in TOKEN_RE.findall(text)]
        self.tokens: List[str] = [stem_token(t) for t in raw]
        # ID-фичи: идентификаторы как единые сущности (урок Q5: разрыв ADR-O-454 дефисами теряет recall)
        self.meta = meta or ChunkMeta({}, set(), False, "docs_other", set())
        for kind_id in ("ADR", "TZ", "GATE", "SESSION"):
            for v in self.meta.ids.get(kind_id, ()):
                for t in TOKEN_RE.findall(v.lower()):
                    if len(t) > 1:
                        self.tokens.append(t)

    @property
    def n_tokens(self) -> int:
        return max(1, len(self.text) // 4)

    def to_json(self) -> dict:
        return {"path": self.path, "ls": self.line_start, "le": self.line_end,
                "h": self.heading, "t": self.text, "k": self.kind, "tk": self.tokens,
                "ids": {k: sorted(v) for k, v in self.meta.ids.items()},
                "st": sorted(self.meta.statuses), "dead": self.meta.dead,
                "g": self.meta.genre, "cr": sorted(self.meta.code_refs)}

    @classmethod
    def from_json(cls, d: dict) -> "Chunk":
        from ekr.doc_meta import ChunkMeta
        m = ChunkMeta(ids={k: set(v) for k, v in d["ids"].items()}, statuses=set(d["st"]),
                      dead=d["dead"], genre=d["g"], code_refs=set(d["cr"]))
        c = cls(d["path"], d["ls"], d["le"], d["h"], d["t"], d["k"], m)
        if "tk" in d:  # токены уже лемматизированы при сборке — не пересчитываем
            c.tokens = d["tk"]
        return c


def walk_files(cfg: EkrConfig) -> List[str]:
    """Обход белого списка include_roots с исключениями. Возвращает абсолютные пути."""
    out: List[str] = []
    for root in cfg.include_roots:
        base = os.path.join(cfg.enigma_root, root)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            rel = os.path.relpath(dirpath, cfg.enigma_root).replace("\\", "/")
            dirnames[:] = [d for d in dirnames if f"{rel}/{d}".lower() not in cfg.excluded_dirs
                           and d not in ("__pycache__",)]
            for fn in filenames:
                if fn.lower().endswith((".md", ".yaml", ".yml", ".py", ".txt", ".json")):
                    out.append(os.path.join(dirpath, fn))
    return out


def split_md(path: str, rel: str, cfg: EkrConfig) -> List[Chunk]:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    out: List[Chunk] = []
    cur_h, cur_s, buf = "(файл)", 1, []

    def flush(le: int) -> None:
        nonlocal buf
        if buf:
            text = "".join(buf)
            meta = parse_meta(text, rel, cfg)
            kind = "oversize" if (le - cur_s) > 160 else "section"
            out.append(Chunk(rel, cur_s, le, cur_h, text, kind, meta))
            buf = []

    for i, ln in enumerate(lines, 1):
        m = HEAD_RE.match(ln)
        if m and buf:
            flush(i - 1)
            cur_h, cur_s = m.group(2).strip(), i
        buf.append(ln)
    flush(len(lines))
    return out


def split_yaml(path: str, rel: str, cfg: EkrConfig) -> List[Chunk]:
    """YAML режется по top-level ключам (урок эксперимента: 910-строчный файл одним чанком — шум)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    out: List[Chunk] = []
    cur_h, cur_s, buf = "(верх)", 1, []
    for i, ln in enumerate(lines, 1):
        m = YAML_KEY_RE.match(ln)
        if m and i > 1 and buf:
            text = "".join(buf)
            out.append(Chunk(rel, cur_s, i - 1, f"{cur_h}", text, "yaml_section", parse_meta(text, rel, cfg)))
            cur_s = i
        if m:
            cur_h = m.group(1)
        buf.append(ln)
    if buf:
        text = "".join(buf)
        out.append(Chunk(rel, cur_s, len(lines), cur_h, text, "yaml_section", parse_meta(text, rel, cfg)))
    return out


def split_py(path: str, rel: str, cfg: EkrConfig) -> List[Chunk]:
    """Python: заголовочная зона файла + блоки class/def (тела не индексируем целиком — токены кода шумят)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            src = f.read()
    except OSError:
        return []
    lines = src.splitlines(True)
    out: List[Chunk] = []
    header_end = 0
    for i, ln in enumerate(lines[:40], 1):
        if PY_DEF_RE.match(ln):
            header_end = i
            break
    head_text = "".join(lines[:header_end]) or "".join(lines[:10])
    out.append(Chunk(rel, 1, max(1, header_end), os.path.basename(path), head_text, "py_header",
                     parse_meta(head_text, rel, cfg)))
    cur_name, cur_s = None, None
    for i, ln in enumerate(lines, 1):
        m = PY_DEF_RE.match(ln)
        if m:
            if cur_name and cur_s is not None:
                seg = "".join(lines[cur_s - 1:i - 1])[:4000]
                out.append(Chunk(rel, cur_s, i - 1, f"{os.path.basename(path)}::{cur_name}",
                                 seg, "py_def", parse_meta(seg, rel, cfg)))
            cur_name, cur_s = (m.group(1) or m.group(2)), i
    if cur_name and cur_s:
        seg = "".join(lines[cur_s - 1:])[:4000]
        out.append(Chunk(rel, cur_s, len(lines), f"{os.path.basename(path)}::{cur_name}",
                         seg, "py_def", parse_meta(seg, rel, cfg)))
    return out


def split_txt_json(path: str, rel: str, cfg: EkrConfig) -> List[Chunk]:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    if len(lines) > 800:  # большие дампы не индексируем построчно
        return []
    text = "".join(lines)
    return [Chunk(rel, 1, len(lines), os.path.basename(path), text, "data_dump",
                  parse_meta(text, rel, cfg))]


def file_splitter(path: str, rel: str, cfg: EkrConfig) -> List[Chunk]:
    if rel.lower().endswith(".md"):
        return split_md(path, rel, cfg)
    if rel.lower().endswith((".yaml", ".yml")):
        return split_yaml(path, rel, cfg)
    if rel.lower().endswith(".py"):
        return split_py(path, rel, cfg)
    return split_txt_json(path, rel, cfg)


def git_sha(cfg: EkrConfig) -> str:
    """SHA головы ENIGMA — привязка индекса к состоянию репозитория (Evidence Layer)."""
    try:
        r = subprocess.run(["git", "-C", cfg.enigma_root, "rev-parse", "HEAD"],
                           capture_output=True, text=True, timeout=15)
        return r.stdout.strip()[:12] if r.returncode == 0 else "unknown"
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"


class Index:
    """Индекс: чанки + файловый кэш (path → mtime/size/sha). Полностью восстанавливаем из исходников."""

    def __init__(self, cfg: EkrConfig) -> None:
        self.cfg = cfg
        self.chunks: List[Chunk] = []
        self.file_fingerprints: Dict[str, Tuple[float, int, str]] = {}
        self.head_sha: str = ""
        # Статусный реестр ADR (авторитет статусов; пересобирается на каждом build — атлас мал)
        from ekr.adr_registry import build_registry
        self.adr_registry = build_registry(cfg)

    def build(self, incremental: bool = True) -> str:
        cache_path = os.path.join(self.cfg.cache_dir, "index_cache.json")
        old: dict = {}
        if incremental and os.path.isfile(cache_path):
            try:
                with open(cache_path, encoding="utf-8") as f:
                    old = json.load(f).get("files", {})
            except (json.JSONDecodeError, OSError):
                old = {}
        new_files: Dict[str, dict] = {}
        all_chunks: List[Chunk] = []
        for p in walk_files(self.cfg):
            rel = os.path.relpath(p, self.cfg.enigma_root).replace("\\", "/")
            try:
                st = os.stat(p)
                fp = (st.st_mtime, st.st_size, "")
            except OSError:
                continue
            cached = old.get(rel)
            if cached and abs(cached["mtime"] - fp[0]) < 1e-6 and cached["size"] == fp[1]:
                for d in cached["chunks"]:
                    all_chunks.append(Chunk.from_json(d))
                new_files[rel] = cached
                continue
            chs = file_splitter(p, rel, self.cfg)
            all_chunks.extend(chs)
            new_files[rel] = {"mtime": fp[0], "size": fp[1],
                              "chunks": [c.to_json() for c in chs]}
        self.chunks = all_chunks
        self.file_fingerprints = new_files
        self.head_sha = git_sha(self.cfg)
        os.makedirs(self.cfg.cache_dir, exist_ok=True)
        with open(cache_path, "w", encoding="utf-8") as f:
            json.dump({"sha": self.head_sha, "built": time.time(), "files": new_files}, f, ensure_ascii=False)
        return self.head_sha


def build_index(cfg: EkrConfig = CONFIG, incremental: bool = True) -> Index:
    idx = Index(cfg)
    idx.build(incremental=incremental)
    if cfg.dense_url:
        # Плотный канал опционален: недоступный сервер не ломает поиск (BM25 остаётся)
        from ekr.dense import DenseIndex
        d = DenseIndex(cfg)
        if d.ensure_built(idx):
            idx._dense = d  # type: ignore[attr-defined]
    return idx
