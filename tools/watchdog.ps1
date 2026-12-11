# 4555-new: держит локальный сервер, Cloudflare-туннель и адрес my-site живыми.
# Запускается планировщиком каждые 2 минуты. Ничего не трогает, пока всё работает.
$ErrorActionPreference = 'Continue'

$root      = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$workerDir = if ($env:CLOUDFLARE_WORKER_DIR) { $env:CLOUDFLARE_WORKER_DIR } else { Join-Path (Split-Path $root -Parent) '4555\deploy\cloudflare-worker' }
$cf        = if ($env:CLOUDFLARED_EXE) { $env:CLOUDFLARED_EXE } else { Join-Path (Split-Path $root -Parent) '4555\deploy\cloudflared.exe' }
$wrangler  = Join-Path $workerDir 'wrangler.toml'
$log       = Join-Path $root 'tools\tunnel.log'
$stateLog  = Join-Path $root 'tools\watchdog.log'
$token     = $env:CLOUDFLARE_API_TOKEN
if (-not $token -and (Test-Path (Join-Path $root '.env'))) {
  $mTok = Select-String -Path (Join-Path $root '.env') -Pattern '^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.+)$' | Select-Object -First 1
  if ($mTok) { $token = $mTok.Matches[0].Groups[1].Value.Trim().Trim('"').Trim("'") }
}
$public    = 'https://my-site.erikassov00.workers.dev'

function Log($msg) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg"
  Add-Content -Path $stateLog -Value $line -Encoding UTF8
}

function LocalOk {
  try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/health' -UseBasicParsing -TimeoutSec 6
    return $r.StatusCode -eq 200
  } catch { return $false }
}

function UrlOk($u) {
  try {
    $r = Invoke-WebRequest -Uri "$u/api/health" -UseBasicParsing -TimeoutSec 12
    return $r.StatusCode -eq 200
  } catch { return $false }
}

# 1. локальный сервер
if (-not (LocalOk)) {
  Log 'server down -> start'
  Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $root 'server.log') -RedirectStandardError (Join-Path $root 'server.err.log') | Out-Null
  Start-Sleep -Seconds 4
  if (-not (LocalOk)) { Log 'server still down'; exit 1 }
}

# 2. текущий адрес туннеля из конфига Worker
$toml = Get-Content $wrangler -Raw
$origin = ([regex]::Match($toml, 'ORIGIN\s*=\s*"([^"]*)"')).Groups[1].Value

# 3. туннель жив?
if (-not $origin -or -not (UrlOk $origin)) {
  Log "tunnel dead ($origin) -> restart"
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
  if (-not $url) { Log 'tunnel URL not found'; exit 1 }
  Log "new tunnel $url"

  $toml = [regex]::Replace($toml, 'ORIGIN\s*=\s*"[^"]*"', "ORIGIN = `"$url`"")
  Set-Content -Path $wrangler -Value $toml -Encoding UTF8

  if (-not $token) { Log 'CLOUDFLARE_API_TOKEN is not set'; exit 1 }
  $env:CLOUDFLARE_API_TOKEN = $token
  Push-Location $workerDir
  try { npx --yes wrangler@latest deploy --config $wrangler | Out-Null }
  finally { Pop-Location }
  Start-Sleep -Seconds 3
}

# 4. публичный адрес
if (UrlOk $public) { }
else { Log 'public address still failing' }

# 5. ngrok-туннель + вотчер (основной origin для Worker; ngrok работает
# через VPN, в отличие от cloudflared). Если ngrok-watch мёртв — поднимаем.
$watchPidFile = Join-Path $root 'tools\ngrok-watch.pid'
$watchAlive = $false
if (Test-Path $watchPidFile) {
  $wpid = [int](Get-Content $watchPidFile -ErrorAction SilentlyContinue)
  $watchAlive = [bool](Get-Process -Id $wpid -ErrorAction SilentlyContinue)
}
if (-not $watchAlive) {
  Log 'ngrok-watch down -> start'
  Start-Process -FilePath 'node' -ArgumentList 'tools\ngrok-watch.cjs' -WorkingDirectory $root -WindowStyle Hidden | Out-Null
}
