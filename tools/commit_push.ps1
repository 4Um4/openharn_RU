# path: D:\OpenHurn\openharn_RU\tools\commit_push.ps1
# Назначение: одна кнопка «закоммитить и отправить», чтобы агенты не забывали
#   push (урок 25.12.2026): git add -A → гейт секретов в staged → commit →
#   push origin <текущая ветка>. Push идёт через прокси из локального конфига
#   репо (http.proxy — туннель).
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tools\commit_push.ps1 -Message "что и почему"
# Коды выхода: 0 — ок (или нечего коммитить); 1 — гейт/push провалились.

param(
    [Parameter(Mandatory=$true)][string]$Message,
    [switch]$NoPush
)
$ErrorActionPreference = 'Continue'
$REPO = Split-Path $PSScriptRoot -Parent

# ГЕЙТ: это git-репо
& git -C $REPO rev-parse --is-inside-work-tree *> $null
if ($LASTEXITCODE -ne 0) { Write-Host "не git-репо: $REPO" -ForegroundColor Red; exit 1 }

$st = & git -C $REPO status --porcelain
if (-not $st) { Write-Host "Дерево чистое — коммитить нечего." -ForegroundColor Yellow; exit 0 }

& git -C $REPO add -A

# Гейт секретов: сканируем ДОБАВЛЕННЫЕ строки диффа
$diff = & git -C $REPO diff --cached -U0
$secretPatterns = @(
    'sk-[A-Za-z0-9]{16,}',                                    # ключи OpenAI-стиля
    'gh[pousr]_[A-Za-z0-9]{20,}',                             # токены GitHub
    '(?i)api[_-]?key\s*[:=]\s*[''"][^''"]{12,}'               # ключ в литерале
)
$hits = @()
foreach ($re in $secretPatterns) { $hits += @($diff | Select-String -Pattern $re) }
if ($hits.Count -gt 0) {
    Write-Host "ПОХОЖЕ НА СЕКРЕТ В ДИФФЕ — коммит отменён:" -ForegroundColor Red
    $hits | Select-Object -First 10 | ForEach-Object { Write-Host "  $($_.Line.Trim())" -ForegroundColor Red }
    & git -C $REPO reset | Out-Null
    exit 1
}

& git -C $REPO commit -m $Message
if ($LASTEXITCODE -ne 0) {
    Write-Host "Коммит отменён (например, pre-commit hook). Смотри вывод выше." -ForegroundColor Red
    exit 1
}
Write-Host "Коммит создан." -ForegroundColor Green

if ($NoPush) { Write-Host "Push пропущен (-NoPush). НЕ ЗАБУДЬ отправить позже!" -ForegroundColor Yellow; exit 0 }

$branch = (& git -C $REPO rev-parse --abbrev-ref HEAD).Trim()
& git -C $REPO push origin $branch
if ($LASTEXITCODE -ne 0) {
    Write-Host "Push провалился. Проверь:" -ForegroundColor Red
    Write-Host "  1) жив ли туннель (Nova http://127.0.0.1:13711 / TunnelLite http://127.0.0.1:13801);" -ForegroundColor Red
    Write-Host "  2) прокси в конфиге репо: git -C '$REPO' config --local http.proxy;" -ForegroundColor Red
    Write-Host "  3) доступность github.com/4Um4/openharn_RU." -ForegroundColor Red
    exit 1
}
Write-Host "Push выполнен." -ForegroundColor Green
exit 0
