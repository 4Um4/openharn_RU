# path: D:\OpenHurn\openharn_RU\tools\pre-commit.ps1
# Назначение: git pre-commit гейт: staged .json — без BOM и валидный;
#   staged .js/.mjs/.cjs — node --check; добавленные строки — без секретов.
#   Любая проваленная проверка отменяет коммит (exit 1).
# Вызывается git'ом через .githooks/pre-commit (core.hooksPath=.githooks).

$ErrorActionPreference = 'Continue'
$REPO  = Split-Path $PSScriptRoot -Parent
$staged = & git -c core.quotepath=off -C $REPO diff --cached --name-only --diff-filter=ACM
$fail = 0

foreach ($f in $staged) {
    $full = Join-Path $REPO $f
    if (-not (Test-Path -LiteralPath $full)) { continue }

    # JSON: без BOM (урок 25.12.2026) и валидный
    if ($f -match '\.json$') {
        $b = [System.IO.File]::ReadAllBytes($full)
        if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) {
            Write-Host "[pre-commit] BOM в JSON: $f — пиши через WriteAllText UTF8 без BOM" -ForegroundColor Red
            $fail++
        }
        try {
            $null = [System.IO.File]::ReadAllText($full, [System.Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
        } catch {
            Write-Host "[pre-commit] невалидный JSON: $f — $($_.Exception.Message)" -ForegroundColor Red
            $fail++
        }
    }

    # JS: синтаксис
    if ($f -match '\.(js|mjs|cjs)$') {
        & node --check $full 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[pre-commit] node --check провалился: $f" -ForegroundColor Red
            $fail++
        }
    }
}

# Секреты в добавленных строках
$diff = & git -c core.quotepath=off -C $REPO diff --cached -U0
$secretPatterns = @(
    'sk-[A-Za-z0-9]{16,}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    '(?i)api[_-]?key\s*[:=]\s*[''"][^''"]{12,}'
)
foreach ($re in $secretPatterns) {
    foreach ($h in @($diff | Select-String -Pattern $re)) {
        Write-Host "[pre-commit] похоже на секрет: $($h.Line.Trim())" -ForegroundColor Red
        $fail++
    }
}

if ($fail -gt 0) {
    Write-Host "[pre-commit] коммит отменён, проблем: $fail" -ForegroundColor Red
    exit 1
}
exit 0
