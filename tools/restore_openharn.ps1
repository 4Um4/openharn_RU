# path: D:\OpenHurn\openharn_RU\tools\restore_openharn.ps1
# Назначение: восстановление живой установки из репо (источник истины):
#   1) плагины user-plugins → ~\.openharn\plugins (только недостающие);
#   2) junction'ы в профиль node_modules (только недостающие);
#   3) манифест профиля: добавить недостающие openharn-* (deps+bundles) и
#      УДАЛИТЬ фантомов (openharn-* без исходника в репо — урок «ctx-meter»),
#      запись строго UTF-8 без BOM;
#   4) ядро (оболочка+мост) и пресеты: репо → установка, если разошлись
#      (прежний файл сохраняется рядом как *.bak-restore).
# Идемпотентно: повторный запуск безвреден. Для применения правок ядра OpenHarn
#   после работы нужно перезапустить (файлы не залочены, скрипт не убивает процесс).
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tools\restore_openharn.ps1

$ErrorActionPreference = 'Stop'
$REPO  = Split-Path $PSScriptRoot -Parent
$APP   = "$env:LOCALAPPDATA\Programs\OpenHarn\resources\app"
$PROF  = "$env:USERPROFILE\.dsh\profiles\web"
$UPLUG = "$env:USERPROFILE\.openharn\plugins"
$manifestPath = "$PROF\package.json"
$done = New-Object System.Collections.Generic.List[string]

function Node-Check([string]$f) {
    & node --check $f 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "node --check провалился: $f" }
}

try {
    # ГЕЙТ 0: всё на месте
    if (-not (Test-Path "$REPO\user-plugins")) { throw "репо не найдено: $REPO" }
    if (-not (Test-Path $APP))  { throw "установка OpenHarn не найдена: $APP" }
    if (-not (Test-Path $manifestPath)) { throw "нет манифеста профиля: $manifestPath" }
    if (Get-Process OpenHarn -ErrorAction SilentlyContinue) {
        Write-Host "ВНИМАНИЕ: OpenHarn запущен — правки применятся после перезапуска программы." -ForegroundColor Yellow
    }

    # 1. Плагины: только недостающие (живые не трогаем)
    New-Item -ItemType Directory -Path $UPLUG -Force | Out-Null
    foreach ($src in (Get-ChildItem "$REPO\user-plugins" -Directory)) {
        $dst = "$UPLUG\$($src.Name)"
        if (Test-Path "$dst\package.json") { continue }
        Copy-Item $src.FullName $dst -Recurse -Force
        Node-Check "$dst\index.js"
        if (Test-Path "$dst\client.js") { Node-Check "$dst\client.js" }
        $done.Add("плагин $($src.Name)") | Out-Null
        Write-Host "  восстановлен плагин: $($src.Name)" -ForegroundColor Green
    }

    # 2. Junction'ы: только недостающие
    New-Item -ItemType Directory -Path "$PROF\node_modules" -Force | Out-Null
    foreach ($src in (Get-ChildItem "$REPO\user-plugins" -Directory)) {
        $link = "$PROF\node_modules\$($src.Name)"
        if (Test-Path "$link\package.json") { continue }
        New-Item -ItemType Junction -Path $link -Target "$UPLUG\$($src.Name)" | Out-Null
        $done.Add("junction $($src.Name)") | Out-Null
        Write-Host "  создан junction: $($src.Name)" -ForegroundColor Green
    }

    # 3. Манифест: согласовать deps и bundles с репо
    Copy-Item $manifestPath "$manifestPath.bak-restore" -Force
    $man = Get-Content $manifestPath -Raw | ConvertFrom-Json
    if (-not $man.dependencies) { $man | Add-Member -NotePropertyName dependencies -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh)          { $man | Add-Member -NotePropertyName dsh -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh.profile)  { $man.dsh | Add-Member -NotePropertyName profile -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh.profile.bundles) { $man.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @() -Force }

    $repoNames = @(Get-ChildItem "$REPO\user-plugins" -Directory | ForEach-Object { $_.Name })
    $changed = $false

    # фантомы: openharn-* без исходника в репо — удаляем из dependencies (урок ctx-meter)
    $phantom = @($man.dependencies.PSObject.Properties | Where-Object { $_.Name -like 'openharn-*' -and $repoNames -notcontains $_.Name })
    foreach ($ph in $phantom) {
        $man.dependencies.PSObject.Properties.Remove($ph.Name)
        $changed = $true
        Write-Host "  удалён фантом из dependencies: $($ph.Name)" -ForegroundColor Yellow
    }

    # недостающие dependencies по file:-схеме (как в restore_all.mjs)
    foreach ($p in $repoNames) {
        $spec = "file:../../../.openharn/plugins/$p"
        $cur = $man.dependencies.PSObject.Properties[$p]
        if (-not $cur -or $cur.Value -ne $spec) {
            $man.dependencies | Add-Member -NotePropertyName $p -NotePropertyValue $spec -Force
            $changed = $true
        }
    }

    # bundles: фантомы прочь, недостающие — добавить
    $bnd  = @($man.dsh.profile.bundles)
    $bnd2 = @($bnd | Where-Object { $_ -notlike 'openharn-*' -or $repoNames -contains $_ })
    foreach ($p in $repoNames) { if ($bnd2 -notcontains $p) { $bnd2 += $p } }
    if (@(Compare-Object $bnd $bnd2 -SyncWindow 0).Count -gt 0) { $changed = $true }
    $man.dsh.profile.bundles = $bnd2

    if ($changed) {
        # ЗАПИСЬ ТОЛЬКО UTF-8 БЕЗ BOM (правило 25.12.2026)
        $json = $man | ConvertTo-Json -Depth 20
        [System.IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
        $done.Add("манифест профиля") | Out-Null
        Write-Host "  манифест согласован (7 плагинов, без фантомов)" -ForegroundColor Green
    } else {
        Write-Host "  манифест уже согласован" -ForegroundColor DarkGray
    }

    # Гейты манифеста: BOM не появился, JSON валиден
    $b0 = [System.IO.File]::ReadAllBytes($manifestPath)
    if ($b0.Length -ge 3 -and $b0[0] -eq 0xEF -and $b0[1] -eq 0xBB -and $b0[2] -eq 0xBF) { throw "BOM появился в манифесте!" }
    $null = Get-Content $manifestPath -Raw | ConvertFrom-Json

    # 4. Ядро: репо → установка, если разошлись (бэкап прежнего)
    $coreFiles = @(
        'app\main.cjs',
        'app\context-menu.cjs',
        'packages\opencode-bridge\src\agent.js',
        'packages\opencode-bridge\src\vision.js',
        'packages\opencode-bridge\lib\index.js'
    )
    foreach ($f in $coreFiles) {
        $src = "$REPO\$f"
        $dst = "$APP\$f"
        if (-not (Test-Path $src)) { throw "в репо нет файла ядра: $f" }
        $need = (-not (Test-Path $dst)) -or ((Get-FileHash $src).Hash -ne (Get-FileHash $dst).Hash)
        if (-not $need) { continue }
        if (Test-Path $dst) { Copy-Item $dst "$dst.bak-restore" -Force }
        New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
        Copy-Item $src $dst -Force
        Node-Check $dst
        $done.Add("ядро: $f") | Out-Null
        Write-Host "  ядро обновлено: $f" -ForegroundColor Green
    }

    # 5. Пресеты: репо → node_modules установки
    $presDir = "$APP\node_modules\@deepseek-ai\dsh-web-app\presets"
    foreach ($pf in (Get-ChildItem "$REPO\patches\dsh-web-app-presets" -Filter *.yml)) {
        $dst = "$presDir\$($pf.Name)"
        if ((Test-Path $dst) -and ((Get-FileHash $dst).Hash -eq (Get-FileHash $pf.FullName).Hash)) { continue }
        if (Test-Path $dst) { Copy-Item $dst "$dst.bak-restore" -Force }
        New-Item -ItemType Directory -Path $presDir -Force | Out-Null
        Copy-Item $pf.FullName $dst -Force
        $done.Add("пресет $($pf.Name)") | Out-Null
        Write-Host "  пресет восстановлен: $($pf.Name)" -ForegroundColor Green
    }

    # 6. Клиентские RU-патчи ядра (черновик не переезжает между чатами и т.п.)
    $patchScript = "$REPO\patches\ru-client-patches\apply_client_patches.mjs"
    if (Test-Path $patchScript) {
        & node $patchScript
        if ($LASTEXITCODE -ne 0) { throw "клиентские RU-патчи не применились — смотри вывод выше" }
        $done.Add("клиентские RU-патчи") | Out-Null
    }

    # 6б. Серверные RU-патчи (компакция: картинки вычищаются из суммаризации)
    $serverPatches = "$REPO\patches\ru-server-patches\apply_server_patches.mjs"
    if (Test-Path $serverPatches) {
        & node $serverPatches
        if ($LASTEXITCODE -ne 0) { throw "серверные RU-патчи не применились — смотри вывод выше" }
        $done.Add("серверные RU-патчи") | Out-Null
    }

    Write-Host "`n=== ИТОГ: выполнено шагов: $($done.Count) ===" -ForegroundColor Cyan
    $done | ForEach-Object { "  - $_" }
    Write-Host "Готово. Запусти OpenHarn, затем tools\check_openharn.ps1 — всё должно быть зелёным." -ForegroundColor Green
    exit 0
} catch {
    Write-Host "ОШИБКА: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Состояние частично изменено. Скрипт идемпотентен — устрани причину и запусти повторно. Бэкапы: *.bak-restore, манифест: package.json.bak-restore" -ForegroundColor Yellow
    exit 1
}
