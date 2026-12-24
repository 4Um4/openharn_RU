# path: ekr/ekr/mutations.py
# Назначение: трассировка «сессия → ADR → коммит» (этап 0.4) — полная цепочка происхождения решения.
# Зависимости: stdlib (re).
# Основные сущности: trace_adr, extract_sessions, extract_commits, MUT_RE, COMMIT_RE

import re
from typing import Dict, List, Set

from ekr.config import EkrConfig
from ekr.indexer import Index

# Строка реестра сессий MUTATIONS (конвенция validate_mutations_counter: - **S###** ...)
MUT_RE = re.compile(r"^\s*[-*]\s*\*\*(S\d+)\*\*\s*(.{0,180})", re.UNICODE)
# Коммиты: «коммит 70f9752», «commit dedab1a6», хэши в скобках
COMMIT_RE = re.compile(
    r"(?:коммит|commit|хэш|sha)\s+[`:]?\s*([0-9a-f]{7,12})\b|[(;]\s*([0-9a-f]{7,12})\s*[,)]",
    re.IGNORECASE,
)


def extract_sessions(text: str) -> Set[str]:
    return set(re.findall(r"\bS\d{2,4}\b", text))


def extract_commits(text: str) -> Set[str]:
    out: Set[str] = set()
    for m in COMMIT_RE.finditer(text):
        out.add(m.group(1) or m.group(2))
    return out


def _adr_keys(idx: Index, adr: str) -> List[str]:
    """Все написания ADR: сам ID + алиасы реестра (перенумерации)."""
    reg = getattr(idx, "adr_registry", None)
    if reg is not None:
        return sorted(reg.all_keys(adr))
    return [adr.lower()]


def trace_adr(idx: Index, adr: str) -> Dict[str, List[str]]:
    """Трассировка: где упоминается ADR — сессии, коммиты, документы, статус из реестра."""
    keys = _adr_keys(idx, adr)
    sessions: Set[str] = set()
    commits: Set[str] = set()
    docs: Dict[str, int] = {}
    for ch in idx.chunks:
        low_text = ch.text.lower()
        hit = any(k in low_text or k in ch.heading.lower() for k in keys)
        if not hit:
            continue
        docs[ch.path] = docs.get(ch.path, 0) + 1
        sessions |= extract_sessions(ch.text)
        commits |= extract_commits(ch.text)
    reg = getattr(idx, "adr_registry", None)
    status = ""
    replacement = ""
    if reg is not None:
        e = reg.get(adr)
        if e is not None:
            status = e.status
            replacement = e.replacement
    return {
        "adr": adr,
        "status": status,
        "replacement": replacement,
        "sessions": sorted(sessions, key=lambda s: int(s[1:]))[:20],
        "commits": sorted(commits)[:12],
        "docs": sorted(docs.items(), key=lambda x: -x[1])[:8],
    }


def render_trace(t: Dict[str, List[str]]) -> str:
    lines = [f"Трассировка {t['adr']}:"]
    if t["status"]:
        mark = " ⚠ ОТМЕНЁН" if any(d in t["status"].upper() for d in ("SUPERSEDED", "REJECTED")) else ""
        lines.append(f"  статус (реестр атласа): {t['status']}{mark}")
    if t["replacement"]:
        lines.append(f"  действует вместо/передан: {t['replacement']}")
    lines.append(f"  сессии: {', '.join(t['sessions']) if t['sessions'] else '—'}")
    lines.append(f"  коммиты: {', '.join(t['commits']) if t['commits'] else '—'}")
    lines.append("  документы:")
    for p, n in t["docs"]:
        lines.append(f"    {p} ({n} фрагм.)")
    return "\n".join(lines)
