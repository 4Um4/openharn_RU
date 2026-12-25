# path: D:\OpenHurn\openharn_RU\tools\sync_from_install.ps1
# Назначение: перенос ПРОВЕРЕННЫХ правок живой установки в репо (обратное restore).
#   Ядро (5 файлов), пресеты (4) и плагины целиком. Выполнять ПОСЛЕ того,
#   как правка проверена живьём (перезапуск + поведение в UI + check_openharn).
#   После синхронизации ОБЯЗАТЕЛЬНО: tools\commit_push.ps1 -Message "..."
# Гейт: git-дерево репо должно быть чистым — иначе незакоммиченные правки
#   смешаются с переносимыми и потеряют авторство.
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tools\sync_from_install.ps1

$ErrorActionPreference = 'Stop'
$REPO  = Split-Path $PSScriptRoot -Parent
$APP   = "$env:LOCALAPPDATA\Programs\OpenHarn\resources\app"
$UPLUG = "$env:USERPROFILE\.openharn\plugins"

try {
    # ГЕЙТ 1: чистое git-дерево
    $dirty = & git -C $REPO status --porcelain
    if ($dirty) {
        throw "git-дерево репо не чистое. Сначала закоммить и отправь текущее (tools\commit_push.ps1), затем повтори sync."
    }
    if (-not (Test-Path $APP)) { throw "установка не найдена: $APP" }

    # 1. Ядро: установка → репо (копия поверх; git покажет дифф)
    $coreFiles = @(
        'app\main.cjs',
        'app\context-menu.cjs',
        'packages\opencode-bridge\src\agent.js',
        'packages\opencode-bridge\src\vision.js',
        'packages\opencode-bridge\lib\index.js'
    )
    foreach ($f in $coreFiles) {
        $src = "$APP\$f"
        $dst = "$REPO\$f"
        if (-not (Test-Path $src)) { throw "в установке нет файла: $f — возможно, изменилась структура после обновления, проверь вручную" }
        New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
        Copy-Item $src $dst -Force
        Write-Host "  ядро → репо: $f"
    }

    # 2. Пресеты: node_modules установки → patches репо
    $presDir = "$APP\node_modules\@deepseek-ai\dsh-web-app\presets"
    foreach ($pf in (Get-ChildItem "$REPO\patches\dsh-web-app-presets" -Filter *.yml)) {
        $src = "$presDir\$($pf.Name)"
        if (-not (Test-Path $src)) {
            Write-Host "  пресет $($pf.Name) в установке отсутствует — пропускаю" -ForegroundColor Yellow
            continue
        }
        Copy-Item $src $pf.FullName -Force
        Write-Host "  пресет → репо: $($pf.Name)"
    }

    # 3. Плагины: живые копии → user-plugins (поверх, без удаления —
    #    лишние файлы будут видны в git diff как добавленные)
    foreach ($d in (Get-ChildItem $UPLUG -Directory)) {
        $dst = "$REPO\user-plugins\$($d.Name)"
        New-Item -ItemType Directory -Path $dst -Force | Out-Null
        Copy-Item "$($d.FullName)\*" $dst -Recurse -Force
        Write-Host "  плагин → репо: $($d.Name)"
    }

    Write-Host "`n=== Изменения в репо ===" -ForegroundColor Cyan
    & git -C $REPO status --short
    Write-Host ""
    Write-Host "Синхронизировано. Теперь ОБЯЗАТЕЛЬНО: tools\commit_push.ps1 -Message `"что и почему`"" -ForegroundColor Green
} catch {
    Write-Host "ОШИБКА: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
