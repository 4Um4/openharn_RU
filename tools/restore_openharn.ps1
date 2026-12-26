# path: D:\OpenHurn\openharn_RU\tools\restore_openharn.ps1
# Назначение: БЕЗОПАСНОЕ восстановление ПОЛЬЗОВАТЕЛЬСКОГО слоя OpenHarn из репо:
#   1) плагины user-plugins -> ~\.openharn\plugins (только недостающие);
#   2) junction'ы в профиль node_modules (только недостающие);
#   3) манифест профиля: deps+bundles согласовать, фантомов вычистить, UTF-8 без BOM;
#   4) RU-патчи (клиентские/серверные) — только по маркерам, идемпотентно.
#
# !!! ЯДРО УСТАНОВКИ (app\, packages\, node_modules\@deepseek-ai\*) ЭТИМ СКРИПТОМ
# !!! НЕ ПЕРЕЗАПИСЫЕТСЯ. Урок 26.12: безусловная перезапись ядра из репо убила
# !!! живые правки и уронила программу («no agent factory registered»).
# !!! Ядро синхронизируется ТОЛЬКО через sync_from_install.ps1 (живое -> репо)
# !!! и -CoreCopy (репо -> живое, ЯВНОЕ разрешение Мастера, с бэкапом и хэш-сверкой).
#
# Идемпотентно; повторный запуск безвреден.

param([switch]$CoreCopy)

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
    if (-not (Test-Path "$REPO\user-plugins")) { throw "репо не найдено: $REPO" }
    if (-not (Test-Path $APP))  { throw "установка не найдена: $APP" }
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
        $idx = "$dst\index.js"
        if (Test-Path $idx) { Node-Check $idx }
        $cli = "$dst\client.js"
        if (Test-Path $cli) { Node-Check $cli }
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

    # 3. Манифест: согласовать с репо (deps+bundles), фантомов удалить
    Copy-Item $manifestPath "$manifestPath.bak-restore" -Force
    $man = Get-Content $manifestPath -Raw | ConvertFrom-Json
    if (-not $man.dependencies) { $man | Add-Member -NotePropertyName dependencies -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh)          { $man | Add-Member -NotePropertyName dsh -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh.profile)  { $man.dsh | Add-Member -NotePropertyName profile -NotePropertyValue (New-Object PSObject) -Force }
    if (-not $man.dsh.profile.bundles) { $man.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @() -Force }

    $repoNames = @(Get-ChildItem "$REPO\user-plugins" -Directory | ForEach-Object { $_.Name })
    $changed = $false
    $phantom = @($man.dependencies.PSObject.Properties | Where-Object { $_.Name -like 'openharn-*' -and $repoNames -notcontains $_.Name })
    foreach ($ph in $phantom) {
        $man.dependencies.PSObject.Properties.Remove($ph.Name)
        $changed = $true
        Write-Host "  удалён фантом из dependencies: $($ph.Name)" -ForegroundColor Yellow
    }
    foreach ($p in $repoNames) {
        $spec = "file:../../../.openharn/plugins/$p"
        $cur = $man.dependencies.PSObject.Properties[$p]
        if (-not $cur -or $cur.Value -ne $spec) {
            $man.dependencies | Add-Member -NotePropertyName $p -NotePropertyValue $spec -Force
            $changed = $true
        }
    }
    $bnd  = @($man.dsh.profile.bundles)
    $bnd2 = @($bnd | Where-Object { $_ -notlike 'openharn-*' -or $repoNames -contains $_ })
    foreach ($p in $repoNames) { if ($bnd2 -notcontains $p) { $bnd2 += $p } }
    if (@(Compare-Object $bnd $bnd2 -SyncWindow 0).Count -gt 0) { $changed = $true }
    $man.dsh.profile.bundles = $bnd2

    if ($changed) {
        $json = $man | ConvertTo-Json -Depth 20
        [System.IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
        $done.Add("манифест профиля") | Out-Null
        Write-Host "  манифест согласован ($($repoNames.Count) плагинов)" -ForegroundColor Green
    } else {
        Write-Host "  манифест уже согласован" -ForegroundColor DarkGray
    }
    $b0 = [System.IO.File]::ReadAllBytes($manifestPath)
    if ($b0.Length -ge 3 -and $b0[0] -eq 0xEF -and $b0[1] -eq 0xBB -and $b0[2] -eq 0xBF) { throw "BOM появился в манифесте!" }
    $null = Get-Content $manifestPath -Raw | ConvertFrom-Json

    # 3.5. Пресеты web-app: репо -> установка (RU-версии поверх стоковых).
    # Урок 26.12: восстановление из npm стирает RU-настройки (/moveon, компакция) —
    # check_openharn проверяет пресеты, а restore обязан их уметь возвращать.
    $presetDst = "$APP\node_modules\@deepseek-ai\dsh-web-app\presets"
    if (-not (Test-Path $presetDst)) {
        Write-Host "  пресеты назначения не найдены: $presetDst — пропуск" -ForegroundColor Yellow
    } else {
        foreach ($pf in (Get-ChildItem "$REPO\patches\dsh-web-app-presets" -Filter *.yml)) {
            $dst = Join-Path $presetDst $pf.Name
            $need = (-not (Test-Path $dst)) -or ((Get-FileHash $pf.FullName).Hash -ne (Get-FileHash $dst).Hash)
            if (-not $need) { continue }
            Copy-Item $pf.FullName $dst -Force
            $bp = [System.IO.File]::ReadAllBytes($dst)
            if ($bp.Length -ge 3 -and $bp[0] -eq 0xEF -and $bp[1] -eq 0xBB -and $bp[2] -eq 0xBF) { throw "BOM появился в пресете: $dst" }
            $done.Add("пресет $($pf.Name)") | Out-Null
            Write-Host "  пресет обновлён из репо: $($pf.Name)" -ForegroundColor Green
        }
    }

    # 3.6. Компактор dsh-compaction-basic: репо -> установка (целиком).
    # Урок 26.12 (вечер): сток 0.2.2-rc.5 молча не создаёт сервис compaction
    # (moveon и компакция мертвы, клон-тест: 0 регистраций против 4), рабочая
    # версия — репо-компактор. apply-ru копирует его в node_modules репо;
    # при сборке не из репо это теряется — restore обязан возвращать.
    $compSrc = "$REPO\patches\dsh-compaction-basic\lib\index.js"
    $compDst = "$APP\node_modules\@deepseek-ai\dsh-compaction-basic\lib\index.js"
    if ((Test-Path $compSrc) -and (Test-Path (Split-Path $compDst -Parent))) {
        $need = (-not (Test-Path $compDst)) -or ((Get-FileHash $compSrc).Hash -ne (Get-FileHash $compDst).Hash)
        if ($need) {
            if (Test-Path $compDst) { Copy-Item $compDst "$compDst.bak-restore" -Force }
            Copy-Item $compSrc $compDst -Force
            Node-Check $compDst
            $bc = [System.IO.File]::ReadAllBytes($compDst)
            if ($bc.Length -ge 3 -and $bc[0] -eq 0xEF -and $bc[1] -eq 0xBB -and $bc[2] -eq 0xBF) { throw "BOM появился в компакторе: $compDst" }
            $done.Add("компактор dsh-compaction-basic") | Out-Null
            Write-Host "  компактор обновлён из репо (сервис compaction)" -ForegroundColor Green
        }
    }

    # 4. RU-патчи (идемпотентны, только по маркерам)
    $patchScript = "$REPO\patches\ru-client-patches\apply_client_patches.mjs"
    if (Test-Path $patchScript) {
        & node $patchScript
        if ($LASTEXITCODE -ne 0) { throw "клиентские RU-патчи не применились — смотри вывод выше" }
        $done.Add("клиентские RU-патчи") | Out-Null
    }
    $serverPatches = "$REPO\patches\ru-server-patches\apply_server_patches.mjs"
    if (Test-Path $serverPatches) {
        & node $serverPatches
        if ($LASTEXITCODE -ne 0) { throw "серверные RU-патчи не применились — смотри вывод выше" }
        $done.Add("серверные RU-патчи") | Out-Null
    }

    # 5. ЯДРО: только по явному -CoreCopy (иначе НЕ ТРОГАЕМ)
    if ($CoreCopy) {
        Write-Host "ЯВНЫЙ режим -CoreCopy: перезапись ядра из репо (с бэкапами)." -ForegroundColor Yellow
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
            if ($f -match '\.(js|cjs)$') { Node-Check $dst }
            $done.Add("ядро: $f") | Out-Null
            Write-Host "  ядро обновлено: $f" -ForegroundColor Green
        }
    } else {
        Write-Host "  ядро не тронуто (правильно). Для явной перезаписи: -CoreCopy" -ForegroundColor DarkGray
    }

    Write-Host ""
    Write-Host "=== ИТОГ: выполнено шагов: $($done.Count) ===" -ForegroundColor Cyan
    $done | ForEach-Object { "  - $_" }
    exit 0
} catch {
    Write-Host "ОШИБКА: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Скрипт идемпотентен — устрани причину и запусти повторно." -ForegroundColor Yellow
    exit 1
}
