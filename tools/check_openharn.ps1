# path: D:\OpenHurn\openharn_RU\tools\check_openharn.ps1
# Назначение: единая проверка целостности OpenHarn «репо ↔ живая установка ↔ профиль».
#   Ловит то, что исторически ломали агенты: BOM в JSON (урок 25.12.2026),
#   битые junction'ы, фантомные плагины в манифесте, рассинхрон ядра/пресетов/
#   плагинов между репо и установкой, устаревшие эталоны ремонтника.
#   Ничего не меняет — только диагностика.
# Зависимости: PowerShell 5.1+, git; прав админа не нужно.
# Основные сущности: $fail (счётчик [FAIL]), секции проверок 1–7.
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tools\check_openharn.ps1
# Коды выхода: 0 — всё OK; 1 — есть [FAIL].

$ErrorActionPreference = 'Continue'
$REPO  = Split-Path $PSScriptRoot -Parent
$APP   = "$env:LOCALAPPDATA\Programs\OpenHarn\resources\app"
$PROF  = "$env:USERPROFILE\.dsh\profiles\web"
$UPLUG = "$env:USERPROFILE\.openharn\plugins"
$REF   = "$env:USERPROFILE\.dsh\tools\reference"
$script:fail = 0

function Ok([string]$m)   { Write-Host "  [OK]   $m" -ForegroundColor Green }
function Fail([string]$m) { Write-Host "  [FAIL] $m" -ForegroundColor Red; $script:fail++ }
function Warn([string]$m) { Write-Host "  [WARN] $m" -ForegroundColor Yellow }

# BOM в JSON = падение Node с невнятным «corrupt» (урок 25.12.2026)
function Test-NoBom([string]$path) {
    $b = [System.IO.File]::ReadAllBytes($path)
    return -not ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
}

function Test-JsonOk([string]$path) {
    try {
        $null = [System.IO.File]::ReadAllText($path, [System.Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
        return $true
    } catch { return $false }
}

# Хэш-сверка пары файлов: $null — одного нет; $true/$false — совпал/разошёлся
function Test-SameFile([string]$a, [string]$b) {
    if (-not (Test-Path $a) -or -not (Test-Path $b)) { return $null }
    return ((Get-FileHash $a -Algorithm SHA256).Hash -eq (Get-FileHash $b -Algorithm SHA256).Hash)
}

function Report-Pair([string]$name, [string]$a, [string]$b) {
    $same = Test-SameFile $a $b
    if     ($null -eq $same) { Fail "$name — файл отсутствует (репо: $(Test-Path $a), установка: $(Test-Path $b))" }
    elseif ($same)           { Ok   $name }
    else                     { Fail "$name — РАЗОШЁЛСЯ между репо и установкой (лечит restore_openharn.ps1 или sync_from_install.ps1)" }
}

Write-Host "=== Проверка OpenHarn — $(Get-Date -Format 'yyyy-MM-dd HH:mm') ===" -ForegroundColor Cyan

# --- 1. Базовые пути ---
Write-Host "`n[1] Базовые пути" -ForegroundColor Cyan
if (Test-Path "$REPO\.git")        { Ok "репо: $REPO" }  else { Fail "репо не найдено: $REPO" }
if (Test-Path "$APP\package.json") { Ok "установка: $APP" } else { Fail "установка не найдена: $APP" }

# --- 2. Профиль web: манифест + junction + фантомы ---
Write-Host "`n[2] Профиль web" -ForegroundColor Cyan
$manifestPath = "$PROF\package.json"
if (-not (Test-Path $manifestPath)) {
    Fail "нет манифеста профиля: $manifestPath"
} else {
    if (Test-NoBom $manifestPath)  { Ok "манифест без BOM" }        else { Fail "манифест содержит BOM — Node его не читает!" }
    if (Test-JsonOk $manifestPath) { Ok "манифест — валидный JSON" } else { Fail "манифест — невалидный JSON" }

    $man      = Get-Content $manifestPath -Raw | ConvertFrom-Json
    $deps     = @($man.dependencies.PSObject.Properties | Where-Object { $_.Name -like 'openharn-*' } | ForEach-Object { $_.Name })
    $bundles  = @($man.dsh.profile.bundles | Where-Object { $_ -like 'openharn-*' })
    $repoPlug = @(Get-ChildItem "$REPO\user-plugins" -Directory | ForEach-Object { $_.Name })
    $all      = @($deps + $bundles + $repoPlug) | Sort-Object -Unique

    foreach ($p in $all) {
        $inDeps = $deps -contains $p
        $inBnd  = $bundles -contains $p
        $inRepo = $repoPlug -contains $p
        $live   = Test-Path "$UPLUG\$p\package.json"
        $junc   = Test-Path "$PROF\node_modules\$p\package.json"
        if (-not $inDeps) { Fail "${p}: нет в dependencies манифеста" }
        if (-not $inBnd)  { Fail "${p}: нет в dsh.profile.bundles" }
        if (-not $inRepo) { Fail "${p}: ФАНТОМ — объявлен в манифесте, но исходника в user-plugins нет (удалить из манифеста)" }
        if ($inRepo -and -not $live) { Fail "${p}: нет живой копии в ~\.openharn\plugins" }
        if ($live -and -not $junc)   { Fail "${p}: junction в profile\node_modules не создан" }
        if ($live -and $junc)        { Ok "$p подключён и жив" }
    }

    # BOM-скан всего JSON профиля (junction'ы включаются автоматически)
    $badBom = @(Get-ChildItem $PROF -Recurse -Filter *.json -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike '*.bak*' -and -not (Test-NoBom $_.FullName) })
    if ($badBom.Count -gt 0) { $badBom | ForEach-Object { Fail "BOM в $($_.FullName)" } }
    else { Ok "BOM-скан JSON профиля чист" }
}

# --- 3. Ядро: репо ↔ установка ---
Write-Host "`n[3] Ядро (оболочка, мост)" -ForegroundColor Cyan
$coreFiles = @(
    'app\main.cjs',
    'app\context-menu.cjs',
    'packages\opencode-bridge\src\agent.js',
    'packages\opencode-bridge\src\vision.js',
    'packages\opencode-bridge\lib\index.js'
)
foreach ($f in $coreFiles) { Report-Pair $f "$REPO\$f" "$APP\$f" }

# --- 4. Пресеты: patches ↔ node_modules установки ---
Write-Host "`n[4] Пресеты web-app" -ForegroundColor Cyan
foreach ($pf in (Get-ChildItem "$REPO\patches\dsh-web-app-presets" -Filter *.yml)) {
    Report-Pair "preset $($pf.Name)" $pf.FullName "$APP\node_modules\@deepseek-ai\dsh-web-app\presets\$($pf.Name)"
}
$badYml = @(Get-ChildItem "$APP\node_modules\@deepseek-ai\dsh-web-app\presets" -Filter *.yml -ErrorAction SilentlyContinue |
    Where-Object { -not (Test-NoBom $_.FullName) })
if ($badYml.Count -gt 0) { $badYml | ForEach-Object { Fail "BOM в пресете $($_.Name)" } }
else { Ok "живые пресеты без BOM" }

# --- 4б. Компактор: репо ↔ установка (сервис compaction для /moveon и компакции) ---
Write-Host "`n[4б] Компактор dsh-compaction-basic" -ForegroundColor Cyan
Report-Pair "compactor lib\index.js" "$REPO\patches\dsh-compaction-basic\lib\index.js" "$APP\node_modules\@deepseek-ai\dsh-compaction-basic\lib\index.js"

# --- 5. Плагины: репо ↔ живые копии (полная hash-сверка) ---
Write-Host "`n[5] Плагины (репо ↔ живые копии)" -ForegroundColor Cyan
foreach ($d in (Get-ChildItem "$REPO\user-plugins" -Directory)) {
    $live = "$UPLUG\$($d.Name)"
    if (-not (Test-Path $live)) { continue }   # отсутствие уже отрапортовано в [2]
    # __pycache__/*.pyc — кэш Python-сборщика, в сравнение не берём (ложный FAIL)
    $f1 = @(Get-ChildItem $d.FullName -Recurse -File | Where-Object { $_.FullName -notmatch '__pycache__|node_modules' -and $_.Extension -ne '.pyc' -and $_.Name -notlike '*.bak*' })
    $f2 = @(Get-ChildItem $live -Recurse -File | Where-Object { $_.FullName -notmatch '__pycache__|node_modules' -and $_.Extension -ne '.pyc' -and $_.Name -notlike '*.bak*' })
    $h1 = @($f1 | Get-FileHash -Algorithm SHA256 | Sort-Object Path)
    $h2 = @($f2 | Get-FileHash -Algorithm SHA256 | Sort-Object Path)
    $eq = ($h1.Count -eq $h2.Count) -and -not (Compare-Object ($h1 | ForEach-Object Hash) ($h2 | ForEach-Object Hash) -SyncWindow 0)
    if ($eq) { Ok "$($d.Name): содержимое совпадает" } else { Fail "$($d.Name): репо и живая копия различаются" }
}

# --- 6. Эталоны ремонтника repair_all.py (устаревшие откатят свежие правки) ---
Write-Host "`n[6] Эталоны ремонтника (~\.dsh\tools\reference)" -ForegroundColor Cyan
if (Test-Path "$REF\agent.js") {
    $same = Test-SameFile "$REF\agent.js" "$REPO\packages\opencode-bridge\src\agent.js"
    if ($same) { Ok "reference\agent.js = репо" }
    else { Fail "reference\agent.js УСТАРЕЛ — ремонтник может откатить свежие правки моста (обнови из репо)" }
} else { Warn "reference\agent.js отсутствует — repair_all не сможет чинить мост" }
if (Test-Path "$REF\presets") {
    $stale = @(Get-ChildItem "$REPO\patches\dsh-web-app-presets" -Filter *.yml | Where-Object {
        $rp = "$REF\presets\$($_.Name)"
        (Test-Path $rp) -and ((Get-FileHash $rp).Hash -ne (Get-FileHash $_.FullName).Hash)
    })
    if ($stale.Count -gt 0) { Fail "устаревшие эталоны пресетов: $(($stale | ForEach-Object Name) -join ', ')" }
    else { Ok "эталоны пресетов = репо" }
} else { Warn "reference\presets отсутствует" }

# --- 6б. Клиентский RU-патч ядра (draft-stay: вложения не протекают между чатами) ---
Write-Host "`n[6б] Клиентские RU-патчи ядра" -ForegroundColor Cyan
$convClient = "$APP\node_modules\@deepseek-ai\dsh-client-ui-conversation\lib\client.js"
if (Test-Path $convClient) {
    if (Select-String -Path $convClient -Pattern 'ctx-draft-stay' -Quiet) {
        Ok "draft-stay применён (черновик остаётся в своём чате)"
    } else {
        Fail "draft-stay НЕ применён — вложения протекают между чатами; лечит restore_openharn.ps1"
    }
} else { Fail "нет клиентского модуля conversation: $convClient" }

$chatClient = "$APP\node_modules\@deepseek-ai\dsh-client-ui-chat\lib\client.js"
if (Test-Path $chatClient) {
    if (Select-String -Path $chatClient -Pattern 'branch-after-commands' -Quiet) {
        Ok "branch-after-commands применён (ветвление работает после команд)"
    } else {
        Fail "branch-after-commands НЕ применён — ветвление серое после команд; лечит apply_client_patches.mjs"
    }
} else { Fail "нет клиентского модуля chat: $chatClient" }

Write-Host "`n[6в] Серверный RU-патч компакции" -ForegroundColor Cyan
$cbIndex = "$APP\node_modules\@deepseek-ai\dsh-compaction-basic\lib\index.js"
if (Test-Path $cbIndex) {
    if (Select-String -Path $cbIndex -Pattern "compaction-text-only-2" -Quiet) { Ok "compaction-text-only применён (компакция работает с картинками)" }
    else { Fail "compaction-text-only НЕ применён - в чатах с картинками компакция падает; лечит restore_openharn.ps1" }
} else { Fail "нет файла компактора: $cbIndex" }

# --- 7. Версии и сессии ---
Write-Host "`n[7] Версии и сессии" -ForegroundColor Cyan
$instVer = (Get-Content "$env:LOCALAPPDATA\Programs\OpenHarn\version" -ErrorAction SilentlyContinue | Out-String).Trim()
$pin     = (Get-Content "$REPO\package.json" -Raw | ConvertFrom-Json).devDependencies.electron
if ("$pin" -like "*$instVer*") { Ok "Electron: установка $instVer = пин репо $pin" }
else { Warn "версия установки ($instVer) и пин репо ($pin) различаются — после обновления прогони check и sync" }

$workspaces = Get-ChildItem "$env:USERPROFILE\.dsh\sessions" -Directory -ErrorAction SilentlyContinue
$sessDirs   = @($workspaces | ForEach-Object { Get-ChildItem $_.FullName -Directory -Filter 'session-*' -ErrorAction SilentlyContinue })
$badSess    = @($sessDirs | Where-Object {
    $log = Join-Path $_.FullName 'session.v4.jsonl.zstd'
    (-not (Test-Path $log)) -or ((Get-Item $log -ErrorAction SilentlyContinue).Length -le 0)
})
if ($badSess.Count -eq 0) { Ok "у всех сессий ($($sessDirs.Count)) есть непустой журнал" }
else { $badSess | ForEach-Object { Warn "сессия без журнала: $($_.FullName)" } }
Write-Host "  (битые журналы чинит: python ~\.dsh\tools\repair_all.py — при ЗАКРЫТОМ OpenHarn)" -ForegroundColor DarkGray

# --- Итог ---
Write-Host "`n=== ИТОГ ===" -ForegroundColor Cyan
if ($script:fail -gt 0) {
    Write-Host "ПРОБЛЕМ: $script:fail — см. [FAIL] выше" -ForegroundColor Red
    exit 1
}
Write-Host "Всё в порядке: репо, установка, профиль и плагины синхронны." -ForegroundColor Green
exit 0
