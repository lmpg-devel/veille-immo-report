[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Invoke-Git {
  param(
    [string]$WorkingDirectory,
    [string[]]$Arguments
  )

  & git -C $WorkingDirectory @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "git -C $WorkingDirectory $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
  }
}

$testParent = if ($env:VEILLE_IMMO_TEST_TEMP_ROOT) {
  $env:VEILLE_IMMO_TEST_TEMP_ROOT
} else {
  "C:\tmp\Codex"
}
$testRoot = Join-Path $testParent ("veille-immo-ci-test-" + [guid]::NewGuid().ToString("N"))
$remote = Join-Path $testRoot "remote.git"
$seed = Join-Path $testRoot "seed"
$runner = Join-Path $testRoot "runner"
$concurrent = Join-Path $testRoot "concurrent"
$originalGitHubActions = $env:GITHUB_ACTIONS
$originalRunnerTemp = $env:RUNNER_TEMP
$originalConcurrentClone = $env:VEILLE_IMMO_TEST_CONCURRENT_CLONE

try {
  New-Item -ItemType Directory -Force -Path $testRoot | Out-Null
  Invoke-Git $testRoot @("init", "--bare", $remote)
  Invoke-Git $testRoot @("init", "-b", "main", $seed)

  New-Item -ItemType Directory -Path (Join-Path $seed "scripts"), (Join-Path $seed "config"), (Join-Path $seed "reports") | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "run-daily-watch-ci.ps1") -Destination (Join-Path $seed "scripts/run-daily-watch-ci.ps1")
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot "protect-publication.mjs") -Destination (Join-Path $seed "scripts/protect-publication.mjs")

  @'
param(
  [string]$ProjectRoot,
  [string]$ConfigPath,
  [string]$OutputDir,
  [int]$PagesPerLocation,
  [int]$RequestDelayMs,
  [string]$PreviousResultsPath
)
$counterPath = Join-Path $ProjectRoot ".generation-attempt"
$attempt = if (Test-Path -LiteralPath $counterPath) { 1 + [int](Get-Content -LiteralPath $counterPath -Raw) } else { 1 }
Set-Content -LiteralPath $counterPath -Value $attempt
if ([string]::IsNullOrWhiteSpace($PreviousResultsPath)) {
  throw "PreviousResultsPath was not passed to the generator"
}
if (-not (Test-Path -LiteralPath $PreviousResultsPath)) {
  throw "PreviousResultsPath was not prepared before generation: $PreviousResultsPath"
}
$previousPayload = Get-Content -LiteralPath $PreviousResultsPath -Raw
if ($previousPayload -notmatch '"generatedAt"\s*:\s*"initial"') {
  throw "PreviousResultsPath does not contain the reset baseline results"
}
$reports = Join-Path $ProjectRoot $OutputDir
New-Item -ItemType Directory -Force -Path $reports | Out-Null
$sourceState = Get-Content -LiteralPath (Join-Path $ProjectRoot "pwa.js") -Raw
Set-Content -LiteralPath (Join-Path $ProjectRoot "index.html") -Value "generated-attempt=$attempt source=$sourceState"
Set-Content -LiteralPath (Join-Path $ProjectRoot "mobile-index.html") -Value "mobile-attempt=$attempt source=$sourceState"
Set-Content -LiteralPath (Join-Path $reports "index.html") -Value "report-attempt=$attempt source=$sourceState"
Set-Content -LiteralPath (Join-Path $reports "veille-immo-test.csv") -Value "id,price`n1,100000"
Set-Content -LiteralPath (Join-Path $reports "veille-immo-test.html") -Value "daily-attempt=$attempt"
Set-Content -LiteralPath (Join-Path $reports "agences-locales-test.csv") -Value "name`nAgency"
Set-Content -LiteralPath (Join-Path $ProjectRoot "results.json") -Value "{`"generatedAt`":`"test-$attempt`",`"listings`":[{`"id`":`"1`"}]}"
Set-Content -LiteralPath (Join-Path $ProjectRoot "results-terrain.json") -Value "{`"generatedAt`":`"terrain-test-$attempt`",`"listings`":[{`"id`":`"terrain-1`"}]}"

# Unsigned fake token, assembled at runtime so no fixture contains a credential.
$fakeToken = ("s" + "k") + "." + ("a" * 40) + "." + ("b" * 43)
Set-Content -LiteralPath (Join-Path $ProjectRoot "results.json") -Value (@{
  generatedAt = "test-$attempt"
  listings = @(@{ id = "1"; price = 100000; photoUrl = "https://api.mapbox.com/static?access_token=$fakeToken" })
  sourceDiagnostics = @(@{ source = "CI fixture"; url = "https://source.example/detail"; message = "Received $fakeToken" })
} | ConvertTo-Json -Depth 5)
Add-Content -LiteralPath (Join-Path $ProjectRoot "index.html") -Value "<!-- $fakeToken -->"
Add-Content -LiteralPath (Join-Path $reports "veille-immo-test.csv") -Value "token,$fakeToken"

if ($attempt -eq 1) {
  $clone = $env:VEILLE_IMMO_TEST_CONCURRENT_CLONE
  git -C $clone pull --ff-only origin main
  if ($LASTEXITCODE -ne 0) { throw "Concurrent clone pull failed" }
  Set-Content -LiteralPath (Join-Path $clone "pwa.js") -Value "concurrent-source-change"
  git -C $clone add pwa.js
  git -C $clone commit -m "Concurrent source update"
  if ($LASTEXITCODE -ne 0) { throw "Concurrent commit failed" }
  git -C $clone push origin main
  if ($LASTEXITCODE -ne 0) { throw "Concurrent push failed" }
}
'@ | Set-Content -LiteralPath (Join-Path $seed "scripts/stub-generate.ps1") -Encoding UTF8

  Set-Content -LiteralPath (Join-Path $seed "index.html") -Value "initial"
  Set-Content -LiteralPath (Join-Path $seed "mobile-index.html") -Value "initial"
  Set-Content -LiteralPath (Join-Path $seed "pwa.js") -Value "initial-source"
  Set-Content -LiteralPath (Join-Path $seed "results.json") -Value '{"generatedAt":"initial","listings":[]}'
  Set-Content -LiteralPath (Join-Path $seed "results-terrain.json") -Value '{"generatedAt":"terrain-initial","listings":[]}'
  Set-Content -LiteralPath (Join-Path $seed "config/veille-immo.json") -Value "{}"
  Set-Content -LiteralPath (Join-Path $seed "reports/index.html") -Value "initial"

  Invoke-Git $seed @("config", "user.name", "CI test")
  Invoke-Git $seed @("config", "user.email", "ci-test@example.invalid")
  Invoke-Git $seed @("remote", "add", "origin", $remote)
  Invoke-Git $seed @("add", ".")
  Invoke-Git $seed @("commit", "-m", "Initial fixture")
  Invoke-Git $seed @("push", "-u", "origin", "main")

  Invoke-Git $testRoot @("clone", "-b", "main", $remote, $runner)
  Invoke-Git $testRoot @("clone", "-b", "main", $remote, $concurrent)
  Invoke-Git $concurrent @("config", "user.name", "Concurrent test")
  Invoke-Git $concurrent @("config", "user.email", "concurrent@example.invalid")

  $env:GITHUB_ACTIONS = "true"
  $env:RUNNER_TEMP = $testRoot
  $env:VEILLE_IMMO_TEST_CONCURRENT_CLONE = $concurrent

  & (Join-Path $runner "scripts/run-daily-watch-ci.ps1") `
    -ProjectRoot $runner `
    -Branch "main" `
    -MaxAttempts 2 `
    -GenerationScript (Join-Path $runner "scripts/stub-generate.ps1")
  if (-not $?) {
    throw "CI publication integration test failed"
  }

  $publishedSource = (& git --git-dir=$remote show "main:pwa.js") -join "`n"
  $publishedIndex = (& git --git-dir=$remote show "main:index.html") -join "`n"
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to inspect published fixture"
  }
  if ($publishedSource.Trim() -ne "concurrent-source-change") {
    throw "Concurrent source change was not preserved"
  }
  if ($publishedIndex -notmatch "generated-attempt=2" -or $publishedIndex -notmatch "concurrent-source-change") {
    throw "Generated output was not rebuilt from the concurrent source update"
  }

  foreach ($publishedPath in @("results.json", "index.html", "reports/veille-immo-test.csv")) {
    $published = (& git --git-dir=$remote show "main:$publishedPath") -join "`n"
    if ($LASTEXITCODE -ne 0 -or $published -notmatch "MAPBOX_SECRET_REMOVED" -or $published -match 'sk\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}') {
      throw "Published fixture was not protected: $publishedPath"
    }
  }
  $publishedPayload = ((& git --git-dir=$remote show "main:results.json") -join "`n") | ConvertFrom-Json
  if ($publishedPayload.listings[0].price -ne 100000) { throw "Listing price changed during protection" }

  # A guard error must stop before commit/push, even after successful generation.
  $beforeFailure = (& git --git-dir=$remote rev-parse main) -join ""
  @'
param($ProjectRoot, $ConfigPath, $OutputDir, $PagesPerLocation, $RequestDelayMs, $PreviousResultsPath)
Remove-Item -LiteralPath (Join-Path $ProjectRoot "mobile-index.html")
'@ | Set-Content -LiteralPath (Join-Path $testRoot "stub-invalid.ps1") -Encoding UTF8
  $guardFailed = $false
  try {
    & (Join-Path $runner "scripts/run-daily-watch-ci.ps1") -ProjectRoot $runner -Branch "main" -MaxAttempts 1 -GenerationScript (Join-Path $testRoot "stub-invalid.ps1")
  } catch {
    $guardFailed = $_.Exception.Message -like "Publication safety check failed*"
  }
  if (-not $guardFailed) { throw "Guard failure did not stop the publication" }
  $afterFailure = (& git --git-dir=$remote rev-parse main) -join ""
  if ($afterFailure -ne $beforeFailure) { throw "Remote changed despite guard failure" }
  $runnerAfterFailure = (& git -C $runner rev-parse HEAD) -join ""
  if ($runnerAfterFailure -ne $beforeFailure) { throw "A commit was created despite guard failure" }

  Write-Output "Daily watch CI concurrency, Mapbox redaction, and fail-closed publication tests: OK"
} finally {
  $env:GITHUB_ACTIONS = $originalGitHubActions
  $env:RUNNER_TEMP = $originalRunnerTemp
  $env:VEILLE_IMMO_TEST_CONCURRENT_CLONE = $originalConcurrentClone

  if (Test-Path -LiteralPath $testRoot) {
    $resolvedTestRoot = (Resolve-Path -LiteralPath $testRoot).Path
    $resolvedTempRoot = (Resolve-Path -LiteralPath $testParent).Path
    if (-not $resolvedTestRoot.StartsWith($resolvedTempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Refusing to remove test directory outside the system temp directory: $resolvedTestRoot"
    }
    Remove-Item -LiteralPath $resolvedTestRoot -Recurse -Force
  }
}
