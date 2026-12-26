param(
    [switch]$Dev,
    [switch]$Rebuild,
    [switch]$NoBrowser,
    [switch]$SyncMaps,
    [switch]$SkipExporter,
    [int]$Port = 8090
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$Root = $PSScriptRoot
$FrontendDir = Join-Path $Root "frontend"
$BackendDir = Join-Path $Root "backend"
$DataDir = Join-Path $Root "data"
$DistDir = Join-Path $FrontendDir "dist"
$ServerExe = Join-Path $BackendDir "bin\wt-server.exe"
$ExporterManifest = Join-Path $Root "tools\wt-scene-exporter\Cargo.toml"
$ExporterExe = Join-Path $Root "tools\wt-scene-exporter\target\release\wt-scene-exporter.exe"
$ExporterFallbackExe = Join-Path $DataDir "tools\wt-scene-exporter.exe"
$Url = "http://localhost:$Port"

function Ensure-SceneExporter {
    if ($SkipExporter -or -not (Test-Path $ExporterManifest)) {
        return
    }
    $hasExporter = (Test-Path $ExporterExe) -or (Test-Path $ExporterFallbackExe)
    if ($hasExporter -and -not $Rebuild) {
        return
    }
    if (-not (Test-CommandExists "cargo")) {
        Write-Host "[!] Rust (cargo) не найден — пропуск сборки wt-scene-exporter." -ForegroundColor Yellow
        Write-Host "    3D-режим будет работать с процедурными моделями и картами высот." -ForegroundColor DarkGray
        Write-Host "    Для реальных 3D-карт и техники из игры установите Rust (https://rustup.rs) и перезапустите с -Rebuild," -ForegroundColor DarkGray
        Write-Host "    либо положите готовый wt-scene-exporter.exe в data\tools\." -ForegroundColor DarkGray
        return
    }
    Write-Host "[*] Сборка 3D-экспортёра (wt-scene-exporter, wt-unpack подтянется автоматически)..." -ForegroundColor Cyan
    & cargo build --release --manifest-path $ExporterManifest
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[!] Не удалось собрать wt-scene-exporter (код $LASTEXITCODE). Запуск продолжится без него." -ForegroundColor Yellow
    } else {
        Write-Host "[OK] wt-scene-exporter готов." -ForegroundColor Green
    }
}

function Test-CommandExists([string]$Name) {
    return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
}

function Test-HasNewerFile([string]$ReferencePath, [System.IO.FileInfo[]]$Files) {
    if (-not (Test-Path $ReferencePath)) {
        return $true
    }
    $refTime = (Get-Item $ReferencePath).LastWriteTime
    foreach ($f in $Files) {
        if ($null -ne $f -and $f.LastWriteTime -gt $refTime) {
            return $true
        }
    }
    return $false
}

function Invoke-SyncMaps {
    if (-not (Test-CommandExists "python")) {
        Write-Host "[!] Python не найден — пропуск синхронизации карт и высот." -ForegroundColor Yellow
        return
    }
    $mapsScript = Join-Path $Root "scripts\sync_maps.py"
    $hmScript = Join-Path $Root "scripts\sync_heightmaps.py"
    if (Test-Path $mapsScript) {
        Write-Host "[*] Синхронизация миникарт (avg_*)..." -ForegroundColor Cyan
        & python $mapsScript --avg-only
    }
    if (Test-Path $hmScript) {
        Write-Host "[*] Синхронизация 3D-высот (avg_*)..." -ForegroundColor Cyan
        & python $hmScript --avg-only
    }
}

function Open-WhenReady([string]$TargetUrl, [string]$HealthUrl) {
    $scriptBlock = {
        param($hUrl, $tUrl)
        for ($i = 0; $i -lt 40; $i++) {
            try {
                $resp = Invoke-WebRequest -Uri $hUrl -UseBasicParsing -TimeoutSec 2
                if ($resp.StatusCode -eq 200) {
                    Start-Process $tUrl | Out-Null
                    return
                }
            } catch {
                Start-Sleep -Milliseconds 300
            }
        }
    }
    Start-Job -ScriptBlock $scriptBlock -ArgumentList $HealthUrl, $TargetUrl | Out-Null
}

Write-Host ""
Write-Host "=== WT Tactical ===" -ForegroundColor Cyan

if (-not (Test-CommandExists "go")) {
    Write-Host "[X] Go не найден в PATH. Установите Go 1.26+ и повторите попытку." -ForegroundColor Red
    exit 1
}
if (-not (Test-CommandExists "npm.cmd")) {
    Write-Host "[X] Node.js / npm не найден в PATH. Установите Node.js 18+ и повторите попытку." -ForegroundColor Red
    exit 1
}

if ($SyncMaps) {
    Invoke-SyncMaps
}

Ensure-SceneExporter

if ($Dev) {
    if (-not (Test-Path (Join-Path $FrontendDir "node_modules"))) {
        Write-Host "[*] Установка зависимостей фронтенда (npm install)..." -ForegroundColor Cyan
        Push-Location $FrontendDir
        try {
            & npm.cmd install
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            Pop-Location
        }
    }

    Write-Host "[*] Запуск в режиме разработки (Backend :$Port + Vite :5173)..." -ForegroundColor Green
    $backendCmd = "Set-Location '$BackendDir'; go run ./cmd/server -addr ':$Port' -data '$DataDir' -static '$DistDir'"
    $backendProc = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-NoExit", "-Command", $backendCmd) -PassThru

    if (-not $NoBrowser) {
        Open-WhenReady -TargetUrl "http://localhost:5173" -HealthUrl "http://127.0.0.1:$Port/api/health"
    }

    Write-Host "[*] Бэкенд запущен в отдельном окне (PID $($backendProc.Id)). Для остановки закройте окно и нажмите Ctrl+C здесь." -ForegroundColor Yellow
    Push-Location $FrontendDir
    try {
        & npm.cmd run dev
    } finally {
        Pop-Location
    }
    exit 0
}

# Production mode: build frontend & backend binary if needed
$distIndex = Join-Path $DistDir "index.html"
$needFrontendBuild = $Rebuild -or (-not (Test-Path $distIndex))
if (-not $needFrontendBuild) {
    $frontendFiles = @()
    $frontendSrcDir = Join-Path $FrontendDir "src"
    if (Test-Path $frontendSrcDir) {
        $frontendFiles += Get-ChildItem -Path $frontendSrcDir -Recurse -File
    }
    foreach ($name in @("index.html", "package.json")) {
        $p = Join-Path $FrontendDir $name
        if (Test-Path $p) {
            $frontendFiles += Get-Item $p
        }
    }
    $needFrontendBuild = Test-HasNewerFile -ReferencePath $distIndex -Files $frontendFiles
}
if ($needFrontendBuild) {
    Push-Location $FrontendDir
    try {
        if (-not (Test-Path "node_modules")) {
            Write-Host "[*] Установка зависимостей фронтенда (npm install)..." -ForegroundColor Cyan
            & npm.cmd install
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        Write-Host "[*] Сборка фронтенда (npm run build)..." -ForegroundColor Cyan
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

$needBackendBuild = $Rebuild -or (-not (Test-Path $ServerExe))
if (-not $needBackendBuild) {
    $backendFiles = @(Get-ChildItem -Path $BackendDir -Recurse -File -Filter "*.go")
    $goMod = Join-Path $BackendDir "go.mod"
    if (Test-Path $goMod) {
        $backendFiles += Get-Item $goMod
    }
    $needBackendBuild = Test-HasNewerFile -ReferencePath $ServerExe -Files $backendFiles
}
if ($needBackendBuild) {
    Write-Host "[*] Сборка сервера (wt-server.exe)..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path (Split-Path $ServerExe -Parent) | Out-Null
    Push-Location $BackendDir
    try {
        & go build -o $ServerExe ./cmd/server
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

if (-not $NoBrowser) {
    Open-WhenReady -TargetUrl $Url -HealthUrl "http://127.0.0.1:$Port/api/health"
}

Write-Host "[*] Запуск сервера: $Url" -ForegroundColor Green
Write-Host "    Для остановки нажмите Ctrl+C." -ForegroundColor DarkGray
Write-Host ""

& $ServerExe -addr ":$Port" -data $DataDir -static $DistDir
exit $LASTEXITCODE
