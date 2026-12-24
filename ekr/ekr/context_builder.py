# path: ekr/ekr/context_builder.py
# Назначение: Context Builder (D4) — сборка контекста для агента: бюджет, дедуп, доверие, evidence, конфликты.
# Зависимости: stdlib (dataclasses).
# Основные сущности: build_context, ContextBlock

from dataclasses import dataclass
from typing import List, Optional

from ekr.config import EkrConfig
from ekr.retrieval import RetrievalResult, search
from ekr.indexer import Index
from ekr.doc_meta import trust_note


@dataclass
class ContextBlock:
    """Единица передаваемого контекста с evidence-заголовком."""

    header: str
    body: str
    trust: Optional[str]
    n_tokens: int

    def render(self) -> str:
        trust = f"\n{self.trust}" if self.trust else ""
        return f"### ИСТОЧНИК: {self.header}\n{trust}\n{self.body.strip()}\n"


def _clip(text: str, max_tokens: int) -> str:
    max_chars = max_tokens * 4
    if len(text) <= max_chars:
        return text
    cut = text[:max_chars]
    nl = cut.rfind("\n")
    return cut[:nl] if nl > max_chars // 2 else cut


def _conflicts(results: List[RetrievalResult]) -> List[str]:
    """Конфликт статусов: у одного ID разные статусы, привязанные к строкам с этим же ID
    (или к адресной карточке — чанку с ID в заголовке). Упоминания ID без статуса не считаются."""
    per_id: dict = {}
    for r in results[:6]:  # только то, что реально попало в контекст
        ch = r.chunk
        heading = ch.heading
        for adr in ch.meta.ids.get("ADR", ()):
            adr_l = adr.lower()
            is_address = adr_l in heading.lower()
            for ln in ch.text.splitlines():
                low = ln.lower()
                if adr_l not in low:
                    continue
                for st in ch.meta.statuses:
                    if st.lower() in low:
                        per_id.setdefault(adr, set()).add(st.split()[0])
                        break
            if is_address:
                head_zone = "\n".join(ch.text.splitlines()[:6]).lower()
                for st in ch.meta.statuses:
                    if st.lower() in head_zone:
                        per_id.setdefault(adr, set()).add(st.split()[0])
    notes: List[str] = []
    for adr, sts in per_id.items():
        if len(sts) > 1:
            notes.append(f"⚠ {adr}: разные статусы в адресных/строчных привязках ({', '.join(sorted(sts))}) — сверяй с атласом ADR.")
    return notes


def build_context(idx: Index, query: str, cfg: EkrConfig,
                  budget_tokens: Optional[int] = None,
                  include_kinds: Optional[tuple] = None) -> str:
    """Собирает контекст под запрос в пределах бюджета токенов. Каждый блок — с evidence."""
    budget = budget_tokens or cfg.budget_tokens_default
    results, _t = search(idx, query, cfg)
    if include_kinds:
        results = [r for r in results if r.chunk.kind in include_kinds or r.via == "id"]
    blocks: List[ContextBlock] = []
    used_files: set = set()
    spent = 0
    for r in results:
        # дедуп: не более 2 блоков из одного файла (против монополии гигантов)
        if list(used_files).count(r.chunk.path) >= 2:
            continue
        used_files.add(r.chunk.path)
        body_tokens = r.chunk.n_tokens
        max_tok = min(cfg.max_chunk_tokens, budget - spent)
        if max_tok <= 150:
            break
        body = _clip(r.chunk.text, max_tok)
        blocks.append(ContextBlock(
            header=r.evidence(),
            body=body,
            trust=trust_note(r.chunk.meta.genre, cfg),
            n_tokens=min(body_tokens, max_tok),
        ))
        spent += blocks[-1].n_tokens
    out: List[str] = ["# EKR: архитектурный контекст ENIGMA", ""]
    out.append(f"Запрос: «{query}» · бюджет ~{budget} токенов · использовано ~{spent} · блоков {len(blocks)} · SHA {idx.head_sha}")
    conf = _conflicts(results)
    if conf:
        out.append("")
        out.append("## ⚠ Конфликты статусов")
        out.extend(conf)
    out.append("")
    for b in blocks:
        out.append(b.render())
    if not blocks:
        out.append("Ничего не найдено — сузь запрос или проверь идентификатор (формат ADR-O-454, S435, GC-01).")
    return "\n".join(out)
