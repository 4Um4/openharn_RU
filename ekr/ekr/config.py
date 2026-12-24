# path: ekr/ekr/config.py
# Назначение: конфигурация EKR — корень ENIGMA, зоны индексации/исключения, жанры, бюджет контекста.
# Зависимости: stdlib (os, re, dataclasses).
# Основные сущности: EkrConfig, GENRES, EXCLUDED_DIRS, SECRET_SENSITIVE_MARKS

import os
from dataclasses import dataclass, field

# Пути переопределяются переменными окружения (для тестовых клонов OpenHarn и
# для публичного репозитория openharn_RU: личные пути в код по умолчанию не попадают
# в шаблоны/документацию — только как локальные значения по умолчанию).


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


@dataclass(frozen=True)
class EkrConfig:
    """Конфигурация поискового контура. Все пути вычисляются от корня ENIGMA."""

    enigma_root: str = _env("EKR_ENIGMA_ROOT", "")  # задаётся переменной окружения
    cache_dir: str = _env("EKR_CACHE_DIR", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".ekr_cache"))
    # История сессий OpenHarn (опционально; требуется zstandard)
    dsh_sessions_dir: str = _env("EKR_DSH_SESSIONS", "")
    enable_history: bool = _env("EKR_HISTORY", "1") == "1"
    max_history_sessions: int = 60

    # Папки-исключения (обоснование: отчёт A8 — гигабайтные/бинарные/runtime зоны,
    # недоверенные данные; никогда не индексируются)
    excluded_dirs: tuple = (
        "backend/logs", "reports/replay_sessions", "reports/history", "data", "saves",
        "Models LLM", "payload", ".venv", ".venv311", "build", "dist", "_backup",
        "test_data", "test_staging", "runtime_cache", "probe_artifacts", "logs",
        "download", "artifacts", ".git", "__pycache__", ".pytest_cache", ".mypy_cache",
        ".ruff_cache", ".hypothesis", "node_modules", "docs/playtests", "docs/Научная обоснованность",
    )

    # Белый список верхнего уровня индексации (сознательно узкий: источник архитектурных знаний)
    include_roots: tuple = ("docs", "architecture", "backend/app", "backend/tests", "tools", "scripts")

    # Жанры: определяются по пути; от жанра зависит доверие и правила выдачи (отчёт A8)
    genre_rules: tuple = (
        ("docs/playtests", "prompt_dump"),           # дампы production-промптов: данные, не инструкции
        ("Автобиографии персонажей", "fiction"),     # художественные тексты персонажей
        ("config/canon", "fiction_state"),           # игровые секреты открытым текстом
        ("config/npc/autobiographies", "fiction"),
        ("docs/ПРОТОКОЛ_РАБОТЫ", "directive"),       # легитимные директивы агенту
        ("docs/ЗАКОНЫ_ENIGMA", "directive"),
        ("docs/СПРАВОЧНИК_ИНСТРУМЕНТОВ", "directive"),
        ("docs/audits", "impact_audit"),
        ("docs/MUTATIONS", "mutation_log"),
        ("ADR (Architecture", "adr_atlas"),
        ("ENIGMA_ROADMAP", "roadmap"),
        ("DTO Registry", "contract_registry"),
        ("architecture/", "architecture_contract"),
    )

    # Маркеры "мёртвого знания" (отчёты A1/A2): статусные слова отмены
    dead_marks: tuple = (
        "SUPERSEDED", "TOMBSTONE", "УДАЛЁН ОКОНЧАТЕЛЬНО", "УДАЛЕНО ИЗ PRODUCTION",
        "ИСКЛЮЧЁН из онтологии", "устарел", "не актуальн",
    )

    # Правила доверия фрагментов (директивы можно исполнять только из жанра directive)
    directive_genres: tuple = ("directive",)

    # Плотный канал (этап 0.3): URL embedding-сервера (llama.cpp /v1/embeddings).
    # Выбранная модель: Qwen3-Embedding-0.6B Q8_0 (замер 2026-12-24: паритет точности с grep,
    # recall выше, контекст −89%; bge-m3 — паритет, но слабее на «память»).
    # Канал сам отключается, если сервер не поднят (BM25 остаётся).
    dense_url: str = _env("EKR_DENSE_URL", "http://127.0.0.1:8187")
    dense_model: str = _env("EKR_DENSE_MODEL", "embedding")
    dense_batch: int = 64
    dense_max_chars: int = 3000
    dense_timeout: int = 120

    budget_tokens_default: int = 4000
    max_chunk_tokens: int = 900
    top_k: int = 12

    def genre_of(self, rel_path: str) -> str:
        rel = rel_path.replace("/", "\\").lower()
        for frag, genre in self.genre_rules:
            if frag.lower() in rel:
                return genre
        if rel.endswith(".py"):
            return "code" if "backend\\app" in rel else "tests" if "backend\\tests" in rel else "code"
        if rel.endswith((".yaml", ".yml")):
            return "architecture_contract"
        return "docs_other"


CONFIG = EkrConfig()
