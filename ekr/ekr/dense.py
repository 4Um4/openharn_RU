# path: ekr/ekr/dense.py
# Назначение: плотный канал (этап 0.3) — эмбеддинги чанков через локальный embedding-сервер
# (llama.cpp /v1/embeddings), кэш векторов в .ekr_cache, косинусный поиск + RRF-слияние.
# Зависимости: stdlib + numpy (лёгкая); при недоступности сервера канал отключается сам (fallback BM25).
# Основные сущности: DenseIndex, rrf_merge, DENSE_RRF_K

import hashlib
import json
import os
import time
import urllib.request
from typing import List, Optional, Tuple

import numpy as np

from ekr.config import EkrConfig
from ekr.indexer import Chunk, Index

DENSE_RRF_K = 60
# e5-семейство требует префиксов задачи (учебная конвенция); bge — без префиксов;
# qwen3-embedding требует instruction в запросе (иначе качество падает — замерено 2026-12-24)
E5_PREFIX_DOC = "passage: "
E5_PREFIX_QUERY = "query: "
QWEN3_INSTRUCT = ("Instruct: найти документацию, решения (ADR), контракты, код и тесты проекта, "
                  "релевантные запросу пользователя\nQuery: ")


def _query_text(query: str, cfg: EkrConfig) -> str:
    m = cfg.dense_model.lower()
    if "e5" in m:
        return E5_PREFIX_QUERY + query
    if "qwen3" in m:
        return QWEN3_INSTRUCT + query
    return query


def _doc_text(text: str, cfg: EkrConfig) -> str:
    if "e5" in cfg.dense_model.lower():
        return E5_PREFIX_DOC + text
    return text


class DenseIndex:
    """Вектора чанков: cosine-матрица + хэши содержимого для инкрементального обновления."""

    def __init__(self, cfg: EkrConfig) -> None:
        self.cfg = cfg
        self.matrix: Optional[np.ndarray] = None  # [n, dim], нормированные
        self.chunk_hash: List[str] = []
        self.available: bool = False
        self.embed_seconds: float = 0.0

    # ---------- API эмбеддингов ----------

    def _embed_api(self, texts: List[str], query_mode: bool = False) -> np.ndarray:
        url = self.cfg.dense_url.rstrip("/") + "/v1/embeddings"
        payload = json.dumps({
            "model": self.cfg.dense_model,
            "input": texts,
        }).encode("utf-8")
        req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=self.cfg.dense_timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
        vecs = [d["embedding"] for d in sorted(data["data"], key=lambda x: x.get("index", 0))]
        return np.asarray(vecs, dtype=np.float32)

    def _embed_texts(self, texts: List[str], query_mode: bool = False) -> np.ndarray:
        if query_mode:
            # query-префиксы/instruct применяются к ЗНАЧЕНИЮ запроса целиком
            texts = [_query_text(t, self.cfg) for t in texts]
        out: List[np.ndarray] = []
        for i in range(0, len(texts), self.cfg.dense_batch):
            batch = texts[i:i + self.cfg.dense_batch]
            if not query_mode:
                batch = [_doc_text(t, self.cfg) for t in batch]
            batch = [t[: self.cfg.dense_max_chars] for t in batch]
            out.append(self._embed_api(batch))
        v = np.vstack(out) if out else np.zeros((0, 1), dtype=np.float32)
        norm = np.linalg.norm(v, axis=1, keepdims=True)
        norm[norm == 0] = 1.0
        return v / norm

    # ---------- построение/загрузка кэша ----------

    @staticmethod
    def _hash_chunk(c: Chunk) -> str:
        h = hashlib.md5()
        h.update(f"{c.path}|{c.line_start}|{c.heading}|{c.text}".encode("utf-8", errors="replace"))
        return h.hexdigest()

    def ensure_built(self, idx: Index) -> bool:
        """Строит/догружает вектора. False — сервер недоступен (канал отключён)."""
        if not self.cfg.dense_url:
            return False
        hashes = [self._hash_chunk(c) for c in idx.chunks]
        cache = os.path.join(self.cfg.cache_dir, f"dense_{self.cfg.dense_model.replace('/', '_')}.npz")
        old_hash: List[str] = []
        old_vec: Optional[np.ndarray] = None
        if os.path.isfile(cache):
            try:
                z = np.load(cache, allow_pickle=False)
                old_hash, old_vec = list(z["hashes"]), z["vecs"]
            except (OSError, ValueError, KeyError):
                old_hash, old_vec = [], None
        reuse: dict = {h: old_vec[i] for i, h in enumerate(old_hash)} if old_vec is not None else {}
        # мелкие чанки (py-фрагменты) в dense не нужны: их покрывают BM25/ID-каналы,
        # а время и шум они множат — индексируем только содержательные
        todo = [i for i, h in enumerate(hashes) if h not in reuse and len(idx.chunks[i].tokens) >= 8]
        texts = [idx.chunks[i].text for i in todo]
        t0 = time.time()
        # цикл батчей с прогресс-печатью и частичным сохранением кэша:
        # прерывание/падение не теряет уже вычисленные вектора (reuse по хэшу при следующем запуске)
        done_vecs: dict = {}
        try:
            for bi in range(0, len(texts), self.cfg.dense_batch):
                batch_texts = [_doc_text(t, self.cfg)[: self.cfg.dense_max_chars]
                               for t in texts[bi:bi + self.cfg.dense_batch]]
                bv = self._embed_api(batch_texts)
                for j, ci in enumerate(todo[bi:bi + self.cfg.dense_batch]):
                    done_vecs[hashes[ci]] = bv[j]
                done = min(bi + self.cfg.dense_batch, len(texts))
                print(f"[dense] {done}/{len(texts)} батч {bi // self.cfg.dense_batch + 1}", flush=True)
                if (bi // self.cfg.dense_batch) % 10 == 9 and done_vecs:
                    self._save_partial(cache, hashes, done_vecs)
        except (OSError, urllib.error.URLError, json.JSONDecodeError, KeyError, ValueError) as e:
            print(f"[ekr] dense-канал отключён: {type(e).__name__}: {e}", flush=True)
            if done_vecs:
                self._save_partial(cache, hashes, done_vecs)  # прогресс не теряем
            return False
        self.embed_seconds = time.time() - t0
        dim = len(next(iter(done_vecs.values()))) if done_vecs else (
            old_vec.shape[1] if old_vec is not None and old_vec.size else 0)
        if dim == 0:
            return False
        self.matrix = np.zeros((len(hashes), dim), dtype=np.float32)
        for i, h in enumerate(hashes):
            if h in reuse:
                self.matrix[i] = reuse[h]
        if done_vecs:
            for i, h in enumerate(hashes):
                if h in done_vecs:
                    self.matrix[i] = done_vecs[h]
        self.chunk_hash = hashes
        self.available = True
        try:
            os.makedirs(self.cfg.cache_dir, exist_ok=True)
            np.savez_compressed(cache, hashes=np.array(hashes), vecs=self.matrix)
        except OSError:
            pass  # кэш — оптимизация: без него пересборка при следующем билде
        return True

    def _save_partial(self, cache: str, hashes: List[str], done_vecs: dict) -> None:
        """Частичный кэш: только вычисленные хэши (следующий запуск продолжит с них)."""
        try:
            os.makedirs(self.cfg.cache_dir, exist_ok=True)
            hs = list(done_vecs.keys())
            vs = np.stack([done_vecs[h] for h in hs])
            np.savez_compressed(cache, hashes=np.array(hs), vecs=vs)
        except OSError:
            pass

    def query_vec(self, query: str) -> Optional[np.ndarray]:
        if not self.available:
            return None
        try:
            v = self._embed_texts([query], query_mode=True)[0]
            return v
        except (OSError, urllib.error.URLError, json.JSONDecodeError, KeyError):
            self.available = False  # сервер отвалился — канал тихо гаснет, BM25 остаётся
            return None

    def top(self, qvec: np.ndarray, k: int = 60) -> List[Tuple[float, int]]:
        sims = self.matrix @ qvec
        order = np.argsort(-sims)[:k]
        return [(float(sims[i]), int(i)) for i in order]


def rrf_merge(bm25_ranked: List[Tuple[float, int]], dense_ranked: List[Tuple[float, int]],
              k: int = DENSE_RRF_K, w_b: float = 1.0) -> List[Tuple[float, int]]:
    """Reciprocal Rank Fusion: устойчивое слияние каналов без подгонки весов.
    w_b — вес второго канала (0.5: dense добирает слабые места BM25, но не размывает уверенный BM25)."""
    scores: dict = {}
    for rank, (s, i) in enumerate(bm25_ranked):
        scores[i] = scores.get(i, 0.0) + 1.0 / (k + rank + 1)
    for rank, (s, i) in enumerate(dense_ranked):
        scores[i] = scores.get(i, 0.0) + w_b / (k + rank + 1)
    return sorted(((s, i) for i, s in scores.items()), key=lambda x: -x[0])
