$expected = "4eca7304a07a42c48887f159ef5ad82ed5a5bd30fe52db4aadae1dd938e26f70"
$out = "C:\Users\Toks\Documents\Apps\softwares\malata\local-ai-chatbot\dolphin-phi.gguf"
$ollama = "C:\Users\Toks\AppData\Local\Programs\Ollama\ollama.exe"
$modelfile = "C:\Users\Toks\Documents\Apps\softwares\malata\local-ai-chatbot\Modelfile"

Write-Host "waiting for download to finish..."
while (Get-Process -Name 'curl' -ErrorAction SilentlyContinue) {
    Start-Sleep -Seconds 30
    $sz = if (Test-Path $out) { [math]::Round((Get-Item $out).Length/1MB) } else { 0 }
    Write-Host "$(Get-Date -Format 'HH:mm:ss') progress: $sz MB"
}
Write-Host "curl exited. Verifying hash..."
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash.ToLower()
Write-Host "got: $hash"
Write-Host "exp: $expected"
if ($hash -ne $expected) { Write-Host "HASH MISMATCH - download corrupt"; exit 1 }
Write-Host "HASH OK."

$up = $false
try { Invoke-RestMethod -Uri "http://localhost:11434/api/tags" -TimeoutSec 3 | Out-Null; $up = $true } catch {}
if (-not $up) { Start-Process -FilePath $ollama -ArgumentList "serve" -WindowStyle Hidden; Start-Sleep -Seconds 6 }

Write-Host "creating model..."
& $ollama create dolphin-phi -f $modelfile
if ($LASTEXITCODE -ne 0) { Write-Host "CREATE FAILED"; exit 1 }
Write-Host "testing model..."
$r = & $ollama run dolphin-phi "Say hello in 5 words." 2>&1
Write-Host "TEST OUTPUT: $r"
Write-Host "DONE"
