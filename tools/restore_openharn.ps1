# path: D:\OpenHurn\openharn_RU\tools\restore_openharn.ps1
# Назначение: ПОЛНЫЙ конур защиты OpenHarn: сначала СОХРАНИТЬ живые правки в репо,
#   затем восстановить битое из репо. Справляется с поломками любого слоя:
#   0) живые правки плагинов/ядра/пресетов -> репо (перед любым ремонтом —
#      чтобы правки Мастера не канули в лету); битые живые файлы (node --check
#      провален) — наоборот, восстанавливаются из репо;
#   1) недостающие плагины user-plugins -> ~\.openharn\plugins;
#   2) junction'ы плагинов в профиль node_modules (только недостающие);
#   2.5) junction'ы импортов @deepseek-ai/* внутри каждой папки плагина
#      (резолв идёт из папки плагина, она вне node_modules дерева);
#   3) манифест профиля: deps+bundles согласовать, фантомов вычистить, UTF-8 без BOM;
#   3.5) RU-пресеты web-app: репо -> установка; битый пресет (failed to parse
#      overlay в логе сервера) — принудительно из репо;
#   3.6) компактор dsh-compaction-basic: репо -> установка (сток 0.2.2-rc.5
#      молча не создаёт сервис compaction — урок 26.12 вечер);
#   4) RU-патчи клиентские/серверные — по маркерам, идемпотентно;
#   5) критические npm-пакеты установки: отсутствующие восстанавливаются из
#      node_modules репо (та же версия по lock).
#
# Ядро (app\, packages\): НЕ перезаписывается безусловно! Умная логика шага 0:
# живой файл валиден -> переносится в репо (источник правок — живая установка);
# живой бит -> восстанавливается из репо. -CoreCopy — форс-режим (репо -> живое).
#
# Идемпотентно; повторный запуск безвреден. После шага 0 — закоммить: commit_push.ps1.

param([switch]$CoreCopy)

$ErrorActionPreference = 'Stop'
$REPO  = Split-Path $PSScriptRoot -Parent
$APP   = "$env:LOCALAPPDATA\Programs\OpenHarn\resources\app"
$PROF  = "$env:USERPROFILE\.dsh\profiles\web"
$UPLUG = "$env:USERPROFILE\.openharn\plugins"
$manifestPath = "$PROF\package.json"
$done = New-Object System.Collections.Generic.List[string]
$savedToRepo = New-Object System.Collections.Generic.List[string]

function Node-Check([string]$f) {
    & node --check $f 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "node --check провалился: $f" }
}
function Test-FileOk([string]$f) {
    if (-not (Test-Path $f)) { return $false }
    & node --check $f 2>&1 | Out-Null
    return ($LASTEXITCODE -eq 0)
}
function Test-Same([string]$a, [string]$b) {
    if (-not (Test-Path $a) -or -not (Test-Path $b)) { return $false }
    return ((Get-FileHash $a).Hash -eq (Get-FileHash $b).Hash)
}

try {
    if (-not (Test-Path "$REPO\user-plugins")) { throw "репо не найдено: $REPO" }
    if (-not (Test-Path $APP))  { throw "установка не найдена: $APP" }
    if (-not (Test-Path $manifestPath)) { throw "нет манифеста профиля: $manifestPath" }
    if (Get-Process OpenHarn -ErrorAction SilentlyContinue) {
        Write-Host "ВНИМАНИЕ: OpenHarn запущен — правки применятся после перезапуска программы." -ForegroundColor Yellow
    }

    # --- 0. ЖИВЫЕ ПРАВКИ -> РЕПО (защита от потери при ремонте) ---
    Write-Host "[0] Живые правки -> репо (биты живые -> из репо)" -ForegroundColor Cyan

    # 0а. Плагины: папка целиком
    foreach ($live in (Get-ChildItem $UPLUG -Directory -ErrorAction SilentlyContinue)) {
        $repoDir = "$REPO\user-plugins\$($live.Name)"
        if (-not (Test-Path $repoDir)) { continue }   # новый плагин вне репо — шаг 1 добавит
        $liveIdx = "$($live.FullName)\index.js"
        $liveCli = "$($live.FullName)\client.js"
        $liveOk = (-not (Test-Path $liveIdx) -or (Test-FileOk $liveIdx)) -and
                  (-not (Test-Path $liveCli) -or (Test-FileOk $liveCli))
        $same = Test-Same $live.FullName $repoDir 2>$null
        if ($same) { continue }
        if ($liveOk) {
            # живая копия валидна и отличается -> она источник правок
            Copy-Item "$($live.FullName)\*" $repoDir -Recurse -Force
            $savedToRepo.Add("плагин $($live.Name)") | Out-Null
            Write-Host "  плагин $($live.Name): живые правки перенесены в репо" -ForegroundColor Green
        } else {
            # живая битая -> восстановление из репо
            Copy-Item $repoDir "$($live.FullName)" -Recurse -Force
            if (Test-Path $liveIdx) { Node-Check $liveIdx }
            if (Test-Path $liveCli) { Node-Check $liveCli }
            $done.Add("плагин $($live.Name) (восстановлен из репо)") | Out-Null
            Write-Host "  плагин $($live.Name): живая копия битая — восстановлена из репо" -ForegroundColor Yellow
        }
    }

    # 0б. Ядро: файл за файлом
    $coreFiles = @(
        'app\main.cjs',
        'app\context-menu.cjs',
        'packages\opencode-bridge\src\agent.js',
        'packages\opencode-bridge\src\vision.js',
        'packages\opencode-bridge\lib\index.js'
    )
    foreach ($f in $coreFiles) {
        $livePath = "$APP\$f"
        $repoPath = "$REPO\$f"
        if (-not (Test-Path $repoPath)) { continue }
        if (-not (Test-Path $livePath)) {
            Copy-Item $repoPath $livePath -Force
            Node-Check $livePath
            $done.Add("ядро $f (восстановлено из репо)") | Out-Null
            Write-Host "  ядро $f отсутствовало — восстановлено из репо" -ForegroundColor Yellow
            continue
        }
        if (Test-Same $livePath $repoPath) { continue }
        if (Test-FileOk $livePath) {
            New-Item -ItemType Directory -Path (Split-Path $repoPath -Parent) -Force | Out-Null
            Copy-Item $livePath $repoPath -Force
            $savedToRepo.Add("ядро $f") | Out-Null
            Write-Host "  ядро ${f}: живая правка перенесена в репо" -ForegroundColor Green
        } else {
            Copy-Item $livePath "$livePath.bak-restore" -Force
            Copy-Item $repoPath $livePath -Force
            Node-Check $livePath
            $done.Add("ядро $f (восстановлено из репо)") | Out-Null
            Write-Host "  ядро ${f}: живой файл битый — восстановлен из репо (бэкап битого: .bak-restore)" -ForegroundColor Yellow
        }
    }

    # 0в. Пресеты: живой бит (failed to parse overlay в логе) -> из репо; иначе живой -> репо
    $presetSrc = "$REPO\patches\dsh-web-app-presets"
    $presetDst = "$APP\node_modules\@deepseek-ai\dsh-web-app\presets"
    if (Test-Path $presetDst) {
        $todayLog = "$env:USERPROFILE\.dsh\logs\server-$([System.DateTime]::UtcNow.ToString('yyyy-MM-dd')).log"
        $broken = @()
        if (Test-Path $todayLog) {
            $broken = @(Select-String -Path $todayLog -Pattern 'failed to parse overlay ([^ ]+\\presets\\[^ ]+\.yml)' -AllMatches |
                ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
        }
        foreach ($pf in (Get-ChildItem $presetSrc -Filter *.yml)) {
            $live = Join-Path $presetDst $pf.Name
            if (-not (Test-Path $live)) {
                Copy-Item $pf.FullName $live -Force
                $done.Add("пресет $($pf.Name) (восстановлен из репо)") | Out-Null
                Write-Host "  пресет $($pf.Name): отсутствовал — восстановлен из репо" -ForegroundColor Yellow
                continue
            }
            if (Test-Same $live $pf.FullName) { continue }
            if ($broken | Where-Object { $_ -like "*\$($pf.Name)" }) {
                Copy-Item $pf.FullName $live -Force
                $done.Add("пресет $($pf.Name) (бит, восстановлен из репо)") | Out-Null
                Write-Host "  пресет $($pf.Name): битый overlay в логе — восстановлен из репо" -ForegroundColor Yellow
            } else {
                Copy-Item $live $pf.FullName -Force
                $savedToRepo.Add("пресет $($pf.Name)") | Out-Null
                Write-Host "  пресет $($pf.Name): живая правка перенесена в репо" -ForegroundColor Green
            }
        }
    }

    # 0г. Компактор: репо всегда истина (сток молча ломает сервис compaction)
    $compSrc = "$REPO\patches\dsh-compaction-basic\lib\index.js"
    $compDst = "$APP\node_modules\@deepseek-ai\dsh-compaction-basic\lib\index.js"
    if ((Test-Path $compSrc) -and (Test-Path (Split-Path $compDst -Parent))) {
        if (-not (Test-Same $compSrc $compDst)) {
            if (Test-Path $compDst) { Copy-Item $compDst "$compDst.bak-restore" -Force }
            Copy-Item $compSrc $compDst -Force
            Node-Check $compDst
            $done.Add("компактор dsh-compaction-basic") | Out-Null
            Write-Host "  компактор: восстановлен из репо (сервис compaction)" -ForegroundColor Yellow
        }
    }

    # --- 1. Недостающие плагины: репо -> живая копия ---
    Write-Host "[1] Плагины: недостающие из репо" -ForegroundColor Cyan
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

    # --- 2. Junction'ы плагинов в профиль ---
    Write-Host "[2] Junction'ы в профиль node_modules" -ForegroundColor Cyan
    New-Item -ItemType Directory -Path "$PROF\node_modules" -Force | Out-Null
    foreach ($src in (Get-ChildItem "$REPO\user-plugins" -Directory)) {
        $link = "$PROF\node_modules\$($src.Name)"
        if (Test-Path "$link\package.json") { continue }
        New-Item -ItemType Junction -Path $link -Target "$UPLUG\$($src.Name)" | Out-Null
        $done.Add("junction $($src.Name)") | Out-Null
        Write-Host "  создан junction: $($src.Name)" -ForegroundColor Green
    }

    # --- 2.5. Junction'ы импортов @deepseek-ai/* внутри папок плагинов ---
    Write-Host "[2.5] Junction'ы импортов плагинов" -ForegroundColor Cyan
    foreach ($plug in (Get-ChildItem $UPLUG -Directory)) {
        $imports = @()
        foreach ($j in (Get-ChildItem $plug.FullName -Filter *.js -ErrorAction SilentlyContinue)) {
            $imports += (Select-String -Path $j.FullName -Pattern 'from\s+[''"](@deepseek-ai/[^''"]+)[''"]' -AllMatches |
                ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value })
        }
        $imports = @($imports | ForEach-Object { ($_ -split '/')[0..1] -join '/' } | Sort-Object -Unique)
        foreach ($imp in $imports) {
            $link = Join-Path $plug.FullName ("node_modules\" + $imp)
            if (Test-Path "$link\package.json") { continue }
            $target = "$APP\node_modules\$imp"
            if (-not (Test-Path "$target\package.json")) {
                Write-Host "  $($plug.Name): пакет $imp отсутствует в установке — см. шаг [5]" -ForegroundColor Yellow
                continue
            }
            New-Item -ItemType Directory -Path (Split-Path $link -Parent) -Force | Out-Null
            New-Item -ItemType Junction -Path $link -Target $target | Out-Null
            $done.Add("junction импорта $($plug.Name) -> $imp") | Out-Null
            Write-Host "  $($plug.Name): junction $imp создан" -ForegroundColor Green
        }
    }

    # --- 3. Манифест: согласовать с репо (deps+bundles), фантомов удалить ---
    Write-Host "[3] Манифест профиля" -ForegroundColor Cyan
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

    # --- 3.5. Пресеты web-app: репо -> установка (битые/стоковые) ---
    Write-Host "[3.5] Пресеты web-app" -ForegroundColor Cyan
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

    # --- 3.6. Компактор dsh-compaction-basic: репо -> установка ---
    Write-Host "[3.6] Компактор" -ForegroundColor Cyan
    if ((Test-Path $compSrc) -and (Test-Path (Split-Path $compDst -Parent))) {
        if (-not (Test-Same $compSrc $compDst)) {
            if (Test-Path $compDst) { Copy-Item $compDst "$compDst.bak-restore" -Force }
            Copy-Item $compSrc $compDst -Force
            Node-Check $compDst
            $bc = [System.IO.File]::ReadAllBytes($compDst)
            if ($bc.Length -ge 3 -and $bc[0] -eq 0xEF -and $bc[1] -eq 0xBB -and $bc[2] -eq 0xBF) { throw "BOM появился в компакторе: $compDst" }
            $done.Add("компактор dsh-compaction-basic") | Out-Null
            Write-Host "  компактор обновлён из репо (сервис compaction)" -ForegroundColor Green
        }
    }

    # --- 4. RU-патчи (идемпотентны, только по маркерам) ---
    Write-Host "[4] RU-патчи" -ForegroundColor Cyan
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

    # --- 5. Критические npm-пакеты: отсутствующие — из node_modules репо ---
    Write-Host "[5] Критические пакеты установки" -ForegroundColor Cyan
    $critical = @(
        '@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-web-app',
        '@deepseek-ai/dsh-agent-preset', '@deepseek-ai/dsh-agent-preset-registry',
        '@deepseek-ai/dsh-compaction', '@deepseek-ai/dsh-compaction-basic',
        '@deepseek-ai/dsh-commands', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm',
        '@deepseek-ai/schemastery', '@deepseek-ai/cosmokit', '@deepseek-ai/cordis'
    )
    foreach ($pkg in $critical) {
        $dstPkg = "$APP\node_modules\$pkg"
        if (Test-Path "$dstPkg\package.json") { continue }
        $srcPkg = "$REPO\node_modules\$pkg"
        if (Test-Path "$srcPkg\package.json") {
            New-Item -ItemType Directory -Path (Split-Path $dstPkg -Parent) -Force | Out-Null
            robocopy $srcPkg $dstPkg /E /NFL /NDL /NJH /NJS | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "robocopy пакета $pkg провалился (код $LASTEXITCODE)" }
            $done.Add("пакет $pkg (из node_modules репо)") | Out-Null
            Write-Host "  пакет $pkg восстановлен из репо" -ForegroundColor Yellow
        } else {
            Write-Host "  пакет $pkg ОТСУТСТВУЕТ и в репо — нужна переустановка npm" -ForegroundColor Red
        }
    }

    # --- ЯДРО: форс-режим -CoreCopy остаётся для осознанной перезаписи ---
    if ($CoreCopy) {
        Write-Host "ЯВНЫЙ режим -CoreCopy: перезапись ядра из репо (с бэкапами)." -ForegroundColor Yellow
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
    }

    Write-Host ""
    Write-Host "=== ИТОГ: выполнено шагов: $($done.Count) ===" -ForegroundColor Cyan
    $done | ForEach-Object { "  - $_" }
    if ($savedToRepo.Count -gt 0) {
        Write-Host ""
        Write-Host "ЖИВЫЕ ПРАВКИ ПЕРЕНЕСЕНЫ В РЕПО ($($savedToRepo.Count)) — ОБЯЗАТЕЛЬНО ЗАКОММИТЬ:" -ForegroundColor Magenta
        Write-Host "  tools\commit_push.ps1 -Message `"живые правки -> репо`"" -ForegroundColor Magenta
        $savedToRepo | ForEach-Object { "  - $_" }
    }
    exit 0
} catch {
    Write-Host "ОШИБКА (строка $($_.InvocationInfo.ScriptLineNumber)): $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Скрипт идемпотентен — устрани причину и запусти повторно." -ForegroundColor Yellow
    exit 1
}
