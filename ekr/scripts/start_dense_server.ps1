# path: ekr/scripts/start_dense_server.ps1
# Назначение: запуск локального embedding-сервера llama.cpp для dense-канала EKR (порт 8187, отдельный от игрового 8181).
# Зависимости: llama-server.exe (есть в поставке ENIGMA: Models LLM\llama), модели в D:\LLM.
# Основные сущности: параметр -Model (qwen3|bge3), -Port
param(
    [ValidateSet("qwen3", "bge3")]
    [string]$Model = "qwen3",
    [int]$Port = 8187,
    [string]$LlamaPath = "",   # путь к llama-server.exe (например, из поставки игры)
    [string]$ModelsDir = "D:\LLM"
)

$ErrorActionPreference = "Stop"
if (-not $LlamaPath) { throw "Укажи -LlamaPath <путь к llama-server.exe> (в поставке ENIGMA: Models LLM\llama\)" }
if (-not (Test-Path $LlamaPath)) { throw "llama-server.exe не найден: $LlamaPath" }

$models = @{
    "qwen3" = @{ file = "$ModelsDir\Qwen3-Embedding-0.6B-Q8_0.gguf"; pooling = "last" }
    "bge3"  = @{ file = "$ModelsDir\bge-m3-Q8_0.gguf";              pooling = "mean" }
}
$m = $models[$Model]
if (-not (Test-Path $m.file)) { throw "модель не найдена: $($m.file) — скачай (см. README, этап 0.3)" }

# ubatch 4096 обязателен: физический батч llama.cpp по умолчанию 512 меньше длинных чанков (замер 2026-12-24: HTTP 500)
& $llama --model $m.file --port $Port --embedding --pooling $m.pooling `
    --ctx-size 8192 --batch-size 4096 --ubatch-size 4096 --threads 8 -ngl 99 --host 127.0.0.1
