# path: ekr/ekr/adr_registry.py
# Назначение: статусный реестр ADR из атласа — авторитет статусов и рёбра SUPERSEDES (этап 0.2 ТЗ).
# Зависимости: stdlib (re).
# Основные сущности: AdrRegistry, build_registry, ADR_HEAD_RE, STATUS_LINE_RE, REPLACEMENT_RE
#
# Атлас — единственный авторитет статусов ADR (ПРОТОКОЛ §10, вердикты Мастера).
# EKR не меняет статусы — только переносит их из атласа в выдачу и понижает отменённое.

import os
import re
from dataclasses import dataclass, field
from typing import Dict, Optional, Set

from ekr.config import EkrConfig

# Заголовок записи — ДВА формата атласа:
# 1) канонический: `ADR-X` [TYPE] **Title** (краткие и STANDALONE-ревизии)
# 2) развёрнутый:  ### ADR-X: Title (H3, без TYPE/бэктиков)
ADR_HEAD_RE = re.compile(
    r"^\s*#{0,6}\s*`?(ADR-[A-Za-z0-9./\-]+)`?\s+\[([A-Z]+)\]\s+\*\*(.+?)\*\*", re.UNICODE
)
ADR_HEAD_H3_RE = re.compile(
    r"^\s*#{1,6}\s+`(ADR-[A-Za-z0-9./\-]+)`?\s*:\s*(.+?)\s*$", re.UNICODE
)
# Статусная строка: Status: … / **Статус:** … / - Status: … (ревизии списком)
STATUS_LINE_RE = re.compile(
    r"^\s*[-*]?\s*(?:\*\*)?(?:Статус|Status)(?:\*\*)?\s*[:：]\s*(.{3,160})", re.UNICODE
)
# Отмена/замена: replacement: ADR-O-435 (бэктики опциональны); перенесено в …; замена: …
REPLACEMENT_RE = re.compile(
    r"(?:replacement\s*:|перенесено в|переезжает в|замена\s*:)\s*`?(ADR-[A-Za-z0-9\-]+)", re.IGNORECASE
)
DEAD_STATUSES = ("SUPERSEDED", "REJECTED", "TOMBSTONE", "ОТМЕНЕН", "ОТМЕНЁН")
# Алиасы нумерации (перенумерации): «канон номера O-400 — перенумерован в O-413» (атлас:622);
# в атласе встречаются краткие формы без префикса ADR- — нормализуются при добавлении
RENUMBER_RE = re.compile(
    r"перенумерован в\s+`?((?:ADR-)?[A-Za-z]{0,4}-?\d+[A-Za-z0-9\-]*)|"
    r"ранее\s+`?((?:ADR-)?[A-Za-z]{0,4}-?\d+[A-Za-z0-9\-]*)",
    re.IGNORECASE,
)

ATLAS_NAME = "ADR (Architecture Decision Records).md"


@dataclass
class AdrEntry:
    adr: str
    title: str = ""
    type: str = ""
    status: str = ""
    replacement: str = ""
    aliases: set = field(default_factory=set)  # другие номера этой записи (перенумерации)


@dataclass
class AdrRegistry:
    entries: Dict[str, AdrEntry] = field(default_factory=dict)

    def normalize(self, adr: str) -> str:
        a = adr.strip().strip("`").strip()
        return a.lower()

    def all_keys(self, adr: str) -> Set[str]:
        """Номер + все его алиасы (перенумерации) в нижнем регистре."""
        e = self.get(adr)
        keys = {self.normalize(adr)}
        if e is not None:
            keys.add(self.normalize(e.adr))
            keys |= {self.normalize(a) for a in e.aliases}
        return keys

    def get(self, adr: str) -> Optional[AdrEntry]:
        return self.entries.get(self.normalize(adr))

    def dead_mark(self, adr: str) -> Optional[str]:
        """Возвращает пометку отмены «ADR-X отменён → действует ADR-Y» или None."""
        e = self.get(adr)
        if e is None or not e.status:
            return None
        head = e.status.split("(")[0].strip()
        for dead in DEAD_STATUSES:
            if dead.lower() in head.lower():
                rep = e.replacement or ""
                return f"{e.adr} отменён ({head})" + (f" → действует {rep}" if rep else "")
        return None


def build_registry(cfg: EkrConfig) -> AdrRegistry:
    """Парсит атлас: границы записей — заголовки обоих форматов; статус — приоритет отмены,
    иначе последняя Status-строка блока; replacement — по паттернам отмены."""
    path = os.path.join(cfg.enigma_root, "docs", ATLAS_NAME)
    reg = AdrRegistry()
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return reg

    def head_of(ln: str):
        m = ADR_HEAD_RE.match(ln)
        if m:
            return m.group(1).strip().strip("`"), m.group(2), m.group(3).strip()
        m = ADR_HEAD_H3_RE.match(ln)
        if m:
            return m.group(1).strip().strip("`"), "", m.group(2).strip()
        return None

    heads = []
    for i, ln in enumerate(lines):
        h = head_of(ln)
        if h:
            heads.append((i, h))

    for k, (start, (adr, typ, title)) in enumerate(heads):
        end = heads[k + 1][0] if k + 1 < len(heads) else len(lines)
        block = "".join(lines[start:end])
        entry = AdrEntry(adr=adr, title=title, type=typ)
        statuses: list = []
        for ln in block.splitlines():
            sm = STATUS_LINE_RE.match(ln)
            if sm:
                statuses.append(sm.group(1).strip().rstrip(")·.").strip())
        rm = REPLACEMENT_RE.search(block)
        if rm:
            entry.replacement = rm.group(1)
        # алиасы нумерации: «перенумерован в ADR-X», «ранее ADR-X» (краткие формы → полная)
        for am in RENUMBER_RE.finditer(block):
            alt = (am.group(1) or am.group(2) or "").strip().strip("`")
            if not alt:
                continue
            if not alt.lower().startswith("adr-"):
                alt = "ADR-" + alt
            if alt.lower() != adr.lower():
                entry.aliases.add(alt)
        if statuses:
            # приоритет отмены: ревизия с SUPERSEDED/REJECTED главнее свежей шапки ACCEPTED
            dead = [s for s in statuses if any(d.lower() in s.lower() for d in DEAD_STATUSES)]
            entry.status = (dead[-1] if dead else statuses[-1])
        prev = reg.entries.get(reg.normalize(adr))
        if prev is not None:
            # вторая ревизия той же записи: статус с отменой главнее, замена заполняется
            if entry.status:
                prev_dead = any(d.lower() in prev.status.lower() for d in DEAD_STATUSES)
                new_dead = any(d.lower() in entry.status.lower() for d in DEAD_STATUSES)
                if new_dead or not prev.status or (not prev_dead and new_dead):
                    prev.status = entry.status
            prev.replacement = prev.replacement or entry.replacement
            if typ and not prev.type:
                prev.type = typ
        elif entry.status or entry.replacement:
            reg.entries[reg.normalize(adr)] = entry
    # алиасы двусторонние: переносумерация A → B значит, что у B тоже есть алиас A
    for e in list(reg.entries.values()):
        for alt in e.aliases:
            other = reg.entries.get(reg.normalize(alt))
            if other is not None:
                other.aliases.add(e.adr)
    return reg
