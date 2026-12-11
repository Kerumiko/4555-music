# Ручной запуск сайта 4555-new: локальный сервер + туннель + постоянный адрес.
# После перезагрузки ПК достаточно запустить этот файл (или ждать планировщик).
$ErrorActionPreference = 'Stop'

$root      = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$workerDir = if ($env:CLOUDFLARE_WORKER_DIR) { $env:CLOUDFLARE_WORKER_DIR } else { Join-Path (Split-Path $root -Parent) '4555\deploy\cloudflare-worker' }
$cf        = if ($env:CLOUDFLARED_EXE) { $env:CLOUDFLARED_EXE } else { Join-Path (Split-Path $root -Parent) '4555\deploy\cloudflared.exe' }
$wrangler  = Join-Path $workerDir 'wrangler.toml'
$log       = Join-Path $root 'tools\tunnel.log'
$token     = $env:CLOUDFLARE_API_TOKEN
if (-not $token -and (Test-Path (Join-Path $root '.env'))) {
  $mTok = Select-String -Path (Join-Path $root '.env') -Pattern '^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.+)$' | Select-Object -First 1
  if ($mTok) { $token = $mTok.Matches[0].Groups[1].Value.Trim().Trim('"').Trim("'") }
}

Write-Host '=== 4555 start ==='

# сервер (перезапускаем только если он не отвечает)
$up = $false
try {
  $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/health' -UseBasicParsing -TimeoutSec 5
  $up = $r.StatusCode -eq 200
} catch {}
if (-not $up) {
  Get-CimInstance Win32_Process -Filter "name='node.exe'" |
    Where-Object { $_.CommandLine -match 'server\.js' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $root 'server.log') -RedirectStandardError (Join-Path $root 'server.err.log') | Out-Null
  Start-Sleep -Seconds 3
  Write-Host 'server on :3000'
} else { Write-Host 'server already on :3000' }

# туннель (перезапускаем только если мёртв)
$toml = Get-Content $wrangler -Raw
$origin = ([regex]::Match($toml, 'ORIGIN\s*=\s*"([^"]*)"')).Groups[1].Value
$tunnelOk = $false
if ($origin) {
  try { $tunnelOk = (Invoke-WebRequest -Uri "$origin/api/health" -UseBasicParsing -TimeoutSec 8).StatusCode -eq 200 } catch {}
}
if ($tunnelOk) {
  Write-Host "tunnel alive: $origin"
} else {
  Get-CimInstance Win32_Process -Filter "name='cloudflared.exe'" |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
  Remove-Item $log, "$log.out" -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $cf -ArgumentList 'tunnel','--url','http://127.0.0.1:3000' `
    -WindowStyle Hidden -RedirectStandardOutput "$log.out" -RedirectStandardError $log | Out-Null

  $url = $null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    if (Test-Path $log) {
      $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1
      if ($m) { $url = $m.Matches[0].Value; break }
    }
  }
  if (-not $url) { throw 'Cannot get tunnel URL. Check internet.' }
  Write-Host "tunnel: $url"

  $toml = [regex]::Replace($toml, 'ORIGIN\s*=\s*"[^"]*"', "ORIGIN = `"$url`"")
  Set-Content -Path $wrangler -Value $toml -Encoding UTF8
  if (-not $token) { throw 'CLOUDFLARE_API_TOKEN is not set (add it to .env or environment variables).' }
  $env:CLOUDFLARE_API_TOKEN = $token
  Push-Location $workerDir
  try { npx --yes wrangler@latest deploy --config $wrangler | Out-Host } finally { Pop-Location }
}

Start-Sleep -Seconds 2
try {
  $r = Invoke-WebRequest -Uri 'https://my-site.erikassov00.workers.dev/api/health' -UseBasicParsing -TimeoutSec 15
  Write-Host "OK https://my-site.erikassov00.workers.dev  HTTP $($r.StatusCode)"
} catch { Write-Host "Check failed: $($_.Exception.Message)" }
