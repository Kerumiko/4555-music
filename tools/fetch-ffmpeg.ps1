$ErrorActionPreference = 'Stop'
$dir = 'D:\Projects\4555-new\tools\ffmpeg'
New-Item -ItemType Directory -Force $dir | Out-Null
if (Test-Path "$dir\bin\ffmpeg.exe") { 'already' | Set-Content "$dir\DONE"; exit 0 }
if (Test-Path "$dir\DONE") { Remove-Item "$dir\DONE" -Force }
& curl.exe -L --retry 3 --retry-delay 2 -o "$dir\ffmpeg.zip" 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
if ($LASTEXITCODE -ne 0) { 'curl failed' | Set-Content "$dir\FAIL"; exit 1 }
Remove-Item "$dir\ffmpeg-extract" -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive -Path "$dir\ffmpeg.zip" -DestinationPath "$dir\ffmpeg-extract" -Force
$exe = Get-ChildItem "$dir\ffmpeg-extract" -Recurse -Filter ffmpeg.exe | Select-Object -First 1
if (-not $exe) { 'no exe' | Set-Content "$dir\FAIL"; exit 1 }
New-Item -ItemType Directory -Force "$dir\bin" | Out-Null
Copy-Item $exe.FullName "$dir\bin\ffmpeg.exe" -Force
Copy-Item (Join-Path $exe.DirectoryName 'ffprobe.exe') "$dir\bin\ffprobe.exe" -Force -ErrorAction SilentlyContinue
& "$dir\bin\ffmpeg.exe" -version | Select-Object -First 1 | Set-Content "$dir\DONE"
Remove-Item "$dir\ffmpeg.zip" -Force -ErrorAction SilentlyContinue
