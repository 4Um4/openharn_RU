# path: ekr/ekr/retrieval.py
# Назначение: Hybrid Retrieval — ID-exact + BM25 (стеммированный) + графовое расширение + статусный фильтр.
# Зависимости: stdlib (math, re).
# Основные сущности: BM25Index, RetrievalResult, search

import math
import re
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from ekr.indexer import Index, Chunk
from ekr.config import EkrConfig

ID_QUERY_RE = re.compile(r"(?:ADR|S\d{2,4}|\bGC|\bINV|O-)\S*", re.IGNORECASE)


@dataclass
class RetrievalResult:
    """Результат поиска: чанк + скор + evidence-поля (Evidence Layer ТЗ D5)."""

    chunk: Chunk
    score: float
    via: str  # "id" | "bm25" | "graph"
    git_sha: str = ""
    alive: bool = True
    note: str = ""  # пометка статусного реестра (например «ADR-X отменён → действует ADR-Y»)
    sessions: str = ""  # сессии-источники для адресных ADR/TZ-карточек (этап 0.4)

    def evidence(self) -> str:
        st = ",".join(sorted(self.chunk.meta.statuses)[:4]) or "статус не указан"
        dead = " ⚠ DEAD-MARK" if self.chunk.meta.dead else ""
        note = f" ⚠ {self.note}" if self.note else ""
        ses = f" · сессии: {self.sessions}" if self.sessions else ""
        return (f"{self.chunk.path}:{self.chunk.line_start}-{self.chunk.line_end} "
                f"[{self.chunk.kind}|{self.chunk.meta.genre}|истина:{self._layer()}|статус:{st}]{dead}{note}{ses} "
                f"via={self.via} score={self.score:.1f} sha={self.git_sha}")

    def _layer(self) -> str:
        from ekr.doc_meta import truth_layer
        return truth_layer(self.chunk.path)


class BM25Index:
    """Классический BM25 над стеммированными токенами чанков (k1=1.5, b=0.75)."""

    def __init__(self, chunks: List[Chunk]) -> None:
        self.ch = chunks
        self.k1, self.b = 1.5, 0.75
        self.df: Dict[str, int] = {}
        self.tfs: List[Dict[str, int]] = []
        for c in chunks:
            tf: Dict[str, int] = {}
            for t in c.tokens:
                tf[t] = tf.get(t, 0) + 1
            self.tfs.append(tf)
            for t in tf:
                self.df[t] = self.df.get(t, 0) + 1
        self.avgdl = sum(len(c.tokens) for c in chunks) / max(1, len(chunks))
        self.N = len(chunks)
        # Головной ID-индекс: ID в заголовке/пути = «адресная» сущность графа
        self.head_index: Dict[str, set] = {}
        for i, ch in enumerate(chunks):
            key = (ch.path + " " + ch.heading).lower()
            for kind in ("ADR", "TZ", "GATE", "SESSION"):
                for v in ch.meta.ids.get(kind, ()):
                    self.head_index.setdefault(v.lower(), set()).add(i)

    def idf(self, t: str) -> float:
        n = self.df.get(t, 0)
        return math.log(1 + (self.N - n + 0.5) / (n + 0.5))

    def score(self, q: List[str], i: int) -> float:
        tf, dl = self.tfs[i], len(self.ch[i].tokens)
        s = 0.0
        for t in q:
            f = tf.get(t, 0)
            if f:
                s += self.idf(t) * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * dl / self.avgdl))
        return s


def _query_tokens(query: str) -> List[str]:
    from ekr.indexer import TOKEN_RE, stem_token
    out: List[str] = []
    for raw in TOKEN_RE.findall(query):
        low = raw.lower()
        out.append(low)
        out.append(stem_token(low))
    return out


def _query_ids(query: str) -> List[str]:
    """Точные идентификаторы из запроса: ADR-O-454, S435, GC-01, INV-..."""
    ids: List[str] = []
    for m in re.finditer(r"\b(?:ADR[- ])?[A-Za-z]*[- ]?\d+(?:\.\d+)?[A-Za-z]?\b", query):
        v = m.group(0).strip(" -")
        if len(v) > 2 and re.search(r"\d", v):
            ids.append(v.lower())
    for m in re.finditer(r"\b(?:GC|INV|COV|TZ|DLG|EPI|MEM|NL|ARC)[-A-Za-z]*-?\d+\b", query, re.IGNORECASE):
        ids.append(m.group(0).lower())
    return ids


def search(idx: Index, query: str, cfg: EkrConfig, include_dead: bool = False) -> Tuple[List[RetrievalResult], Dict[str, float]]:
    """Гибридный поиск: (1) ID-exact, (2) BM25 с регуляторами, (3) графовое расширение. Возвращает результаты и тайминги."""
    t = {"total": time.time()}
    bm: Optional[BM25Index] = getattr(idx, "_bm25", None)
    if bm is None:
        bm = BM25Index(idx.chunks)
        idx._bm25 = bm  # type: ignore[attr-defined]
    hits: Dict[int, Tuple[float, str]] = {}

    # 1) ID-exact: запрос содержит идентификатор -> чанки, где он в заголовке/пути, + весомые упоминания
    for qid in _query_ids(query):
        for j in bm.head_index.get(qid, ()):
            hits[j] = max(hits.get(j, (0.0, "")), (50.0, "id"))
        for i, ch in enumerate(idx.chunks):
            if qid.lower() in (ch.path + " " + ch.heading).lower() and i not in hits:
                hits[i] = (45.0, "id")

    # 2) BM25 + регуляторы (BM25F-лайт): жанровый вес, буст заголовка, штраф мелочи.
    # Обоснование: в полном корпусе (12k мелких py-чанков) короткий чанк со случайным
    # редким словом вытесняет документацию; заголовок py-чанка = имя class/def и адресен.
    q = _query_tokens(query)
    GENRE_WEIGHT = {
        "code": 0.55, "tests": 0.7, "data_dump": 0.4,
        "prompt_dump": 0.25, "fiction": 0.35, "fiction_state": 0.3,
    }
    q_set = {t for t in q if len(t) >= 3}
    for i in range(len(bm.ch)):
        s = bm.score(q, i)
        if s <= 0:
            continue
        ch = idx.chunks[i]
        s *= GENRE_WEIGHT.get(ch.meta.genre, 1.0)
        head_low = (ch.path + " " + ch.heading).lower()
        head_hit = any(t in head_low for t in q_set)
        if head_hit:
            s *= 1.6
        elif ch.meta.genre in ("code", "tests"):
            # код/тест без адресного совпадения заголовка — случайное лексическое совпадение
            s *= 0.65
        if len(ch.tokens) < 30:
            s *= 0.6
        if i in hits:
            prev = hits[i]
            hits[i] = (prev[0] + s, prev[1] + "+bm25")
        else:
            hits[i] = (s, "bm25")

    ranked = sorted(((s, i, v) for i, (s, v) in hits.items()), key=lambda x: -x[0])[: cfg.top_k * 2]

    # 2.5) Плотный канал (этап 0.3): косинусный поиск + RRF-слияние с BM25-каналом.
    # ID-канал остаётся адресным (его веса в RRF не сливаются — идентификаторы точны сами по себе).
    dense = getattr(idx, "_dense", None)
    if dense is not None and dense.available:
        from ekr.dense import rrf_merge
        qv = dense.query_vec(query)
        if qv is not None:
            dense_top = dense.top(qv, k=cfg.top_k * 5)
            bm25_list = [(s, i) for s, i, v in ranked][: cfg.top_k * 5]
            fused = rrf_merge(bm25_list, dense_top, w_b=0.5)
            # ID-канал — третий ранжированный канал RRF (адресные карточки точны сами по себе)
            id_list = sorted(((s, i) for s, i, v in ranked if v.startswith("id")), key=lambda x: -x[0])
            if id_list:
                fused = rrf_merge(fused, id_list)
            # канонический источник финального ranked — hits: перезаписываем им слияние
            hits = {i: (s * 100.0, "bm25+dense") for s, i in fused}
            # ranked тоже перезаписываем: графовое расширение дальше должно работать в шкале RRF
            ranked = sorted(((s, i, v) for i, (s, v) in hits.items()), key=lambda x: -x[0])

    # 3) Графовое расширение: топ-чанки упоминают ID -> поднять адресные чанки этих ID
    for s, i, v in ranked[: cfg.top_k]:
        for kind in ("ADR", "TZ", "GATE", "SESSION"):
            for vid in idx.chunks[i].meta.ids.get(kind, ()):
                for j in bm.head_index.get(vid.lower(), ()):
                    if j != i and j not in hits:
                        hits[j] = (s * 0.3, "graph")
    ranked = sorted(((s, i, v) for i, (s, v) in hits.items()), key=lambda x: -x[0])

    results: List[RetrievalResult] = []
    per_file: Dict[str, int] = {}
    reg = getattr(idx, "adr_registry", None)
    for s, i, v in ranked:
        ch = idx.chunks[i]
        if not include_dead and ch.meta.dead and "adr" not in ch.path.lower():
            # мёртвые пометки в IMPACT-файлах оставляем (это история отмен), в прочих — фильтруем
            if ch.meta.genre not in ("impact_audit", "mutation_log"):
                continue
        # статусный реестр (этап 0.2): ADR из атласа с отменой → пометка и понижение адресной карточки
        note = ""
        if reg is not None:
            for adr in ch.meta.ids.get("ADR", ()):
                dead = reg.dead_mark(adr)
                if dead:
                    is_address = adr.lower() in ch.heading.lower()
                    if is_address:
                        s *= 0.5  # карточка отменённого решения — вниз выдачи
                    note = dead
                    break
        # diversity: не более 3 чанков из одного файла (мелкие py-чанки монополизируют выдачу)
        if per_file.get(ch.path, 0) >= 3:
            continue
        per_file[ch.path] = per_file.get(ch.path, 0) + 1
        # адресная карточка (ADR/TZ в заголовке) → показать сессии-источники из текста чанка
        sessions = ""
        head_l = ch.heading.lower()
        if any(x.lower() in head_l for x in ch.meta.ids.get("ADR", ()) | ch.meta.ids.get("TZ", ())):
            ses = sorted(ch.meta.ids.get("SESSION", ()), key=lambda x: int(x[1:]))[:8]
            if ses:
                sessions = ", ".join(ses)
        results.append(RetrievalResult(chunk=ch, score=s, via=v, git_sha=idx.head_sha,
                                       note=note, sessions=sessions))
        if len(results) >= cfg.top_k:
            break
    t["total"] = time.time() - t["total"]
    return results, t
