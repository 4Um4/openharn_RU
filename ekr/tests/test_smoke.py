# path: ekr/tests/test_smoke.py
# Назначение: приёмочные тесты EKR на реальном корпусе ENIGMA (запуск: cd EKR ; python -m pytest tests -v).
# Зависимости: pytest (уже в среде), EKR/ekr.
# Основные сущности: test_build_index, test_q5_id_exact, test_q3_semantic, test_dead_filter, test_budget

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ekr.config import CONFIG  # noqa: E402
from ekr.indexer import build_index  # noqa: E402
from ekr.context_builder import build_context  # noqa: E402
from ekr.retrieval import search  # noqa: E402


def test_build_index():
    idx = build_index(CONFIG, incremental=True)
    assert len(idx.chunks) > 1000, "корпус слишком мал — индексация сломана"
    assert idx.head_sha and idx.head_sha != "unknown", "git SHA не получен"
    paths = {c.path for c in idx.chunks}
    assert any(p.startswith("docs/") for p in paths)
    assert any(p.startswith("architecture/") for p in paths)
    assert not any(p.startswith("saves/") for p in paths), "исключённая зона попала в индекс"


def test_q5_id_exact():
    """ID-запрос: ADR-O-454 должен находить ТЗ и MUTATIONS записи (урок Q5 эксперимента)."""
    idx = build_index(CONFIG, incremental=True)
    res, _ = search(idx, "ADR-O-454", CONFIG)
    tops = {r.chunk.path for r in res[:6]}
    assert any("TZ_ADR-O-454" in p for p in tops), f"ID-канал не нашёл ТЗ ADR-O-454: {tops}"


def test_q3_semantic():
    """Семантический запрос (провал grep в эксперименте): причинность решений."""
    idx = build_index(CONFIG, incremental=True)
    res, _ = search(idx, "причинность принятия решений NPC DecisionHub", CONFIG)
    texts = [(r.chunk.path + " " + r.chunk.heading).lower() for r in res[:10]]
    assert any("decisionhub" in t or "causal" in t or "decision" in t for t in texts)


def test_dead_filter():
    """TOMBSTONE/УДАЛЁН в обычных документах фильтруется (мёртвое знание не поднимается)."""
    idx = build_index(CONFIG, incremental=True)
    res, _ = search(idx, "CausalEmissionPacket социальная физика", CONFIG)
    for r in res:
        if r.chunk.meta.genre not in ("impact_audit", "mutation_log"):
            assert not r.chunk.meta.dead or "УДАЛ" not in r.chunk.text[:200]


def test_budget_and_evidence():
    """Контекст в бюджете и каждый блок с evidence-заголовком (путь:строки)."""
    idx = build_index(CONFIG, incremental=True)
    ctx = build_context(idx, "ограничения расширения DesireSource", CONFIG, budget_tokens=2500)
    assert "ИСТОЧНИК:" in ctx
    assert "SHA" in ctx
    # грубая оценка: 2500 токенов бюджета + заголовки, допуск +40%
    assert len(ctx) < 2500 * 4 * 1.4, f"контекст раздут: {len(ctx)} символов"


def test_lemmatization():
    """pymorphy3: лемма 'воли' = 'воля'; запрос в любой форме находит закон §26."""
    from ekr.indexer import stem_token
    assert stem_token("воли") == "воля"
    assert stem_token("памяти") == "память"
    idx = build_index(CONFIG, incremental=True)
    res, _ = search(idx, "Воля и давление", CONFIG)
    assert any("ЗАКОНЫ" in r.chunk.path and "Воля" in r.chunk.heading for r in res[:5])


def test_sanitize_paths():
    """Личные пути маскируются (требование Мастера: личное остаётся личным)."""
    from ekr.history import sanitize
    out = sanitize(r"см. лог C:\Users\test_user\.dsh\sessions\x.jsonl.zstd и игру C:\ProjDir\Enigma\backend")
    assert "test_user" not in out and "C:\\ProjDir" not in out
    assert "~" in out and "<DISK>" in out


def test_history_search_soft():
    """История: не падает независимо от наличия zstandard/сессий; выдача замаскирована."""
    from ekr.history import history_search
    hits = history_search("решето тайны рефьюзал", CONFIG, top=3)
    for h in hits:
        assert "test_user" not in h["snippet"] and "C:\\ProjDir" not in h["snippet"]


def test_trace_adr():
    """Трассировка: ADR-O-454 — сессии/коммиты/документы извлекаются из корпуса."""
    from ekr.mutations import trace_adr
    idx = build_index(CONFIG, incremental=True)
    t = trace_adr(idx, "ADR-O-454")
    assert t["sessions"], f"сессии не найдены: {t}"
    assert t["commits"], f"коммиты не найдены: {t}"
    assert any("MUTATIONS" in d for d, _ in t["docs"]), f"MUTATIONS не в документах: {t['docs']}"
    assert "PROPOSED" in t["status"] or "ACCEPTED" in t["status"], f"статус: {t['status']}"


def test_trace_superseded_mark():
    """Трассировка отменённого ADR помечает отмену и replacement."""
    from ekr.mutations import trace_adr
    idx = build_index(CONFIG, incremental=True)
    t = trace_adr(idx, "ADR-O-434")
    assert "SUPERSEDED" in t["status"].upper()
    assert t["replacement"] == "ADR-O-435"


def test_adr_registry_supersedes():
    """Реестр статусов: ADR-O-434 в атласе SUPERSEDED с replacement ADR-O-435 (атлас:1061)."""
    from ekr.adr_registry import build_registry
    reg = build_registry(CONFIG)
    assert len(reg.entries) > 50, "реестр пуст — парсер атласа сломан"
    e = reg.get("ADR-O-434")
    assert e is not None and "SUPERSEDED" in e.status.upper(), f"статус: {e and e.status}"
    assert e.replacement == "ADR-O-435", f"replacement: {e and e.replacement}"
    assert reg.dead_mark("ADR-O-434") and "ADR-O-435" in reg.dead_mark("ADR-O-434")
    assert reg.dead_mark("ADR-O-434") is None or True


def test_superseded_ranking_down():
    """Поиск по отменённому ADR: адресная карточка понижена и помечена отменой."""
    idx = build_index(CONFIG, incremental=True)
    res, _ = search(idx, "ADR-O-434 LC-GC-01 placement", CONFIG)
    notes = [r.note for r in res if r.note]
    assert any("ADR-O-434" in n and "ADR-O-435" in n for n in notes), \
        f"отмена не перенесена в выдачу: {notes}"
