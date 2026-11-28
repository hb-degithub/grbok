#!/usr/bin/env pwsh
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$target = Join-Path $PSScriptRoot 'pre-deploy-check.ps1'
$source = Get-Content -LiteralPath $target -Raw
$baselineScript = Join-Path $repoRoot 'tests/search-relevance/r3_search_baseline.py'
$baseline = Get-Content -LiteralPath $baselineScript -Raw

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "PREDEPLOY_MANIFEST_TEST: $Message" }
}

Assert-True ($source -match '\$totalStages\s*=\s*31\b') 'aggregate stage count must be 31'
Assert-True (-not $source.Contains('Read-Host')) 'aggregate gate must remain noninteractive'

foreach ($required in @(
    "'test-pre-deploy-manifest'",
    "'test-offline-ci-contract'",
    "'test-hook-log-safety'",
    'hook_log_safety.test.js',
    "'test-search-api-injection'",
    'search_api_injection.test.js',
    "'R3 real PocketBase search relevance baseline'",
    'r3_search_baseline.py',
    'R3_PB_BIN',
    'R3_SQLITE3_BIN',
    'PocketBase 0.22.48',
    "'test-comment-like-dedup'",
    'comment_like_dedup.test.js',
    "'post-build sensitive-check'",
    "'test-account-retention-local -All'",
    "'test-security-rate-local -All'",
    "'check-real-ip-chain'",
    "'check-auth-facade-cutover'",
    "'check-mail-archive-config'",
    "'stats/friend backend contracts'",
    "'test-stats-friend-local.ps1'",
    "'guestbook durable quota'",
    "'test-guestbook-local.ps1'",
    "'gallery passkey audit'",
    "'test-gallery-local.ps1'"
)) {
    Assert-True ($source.Contains($required)) "aggregate gate is missing $required"
}

Assert-True ($source -match '\$frontendBackendOfflineArguments\s*=\s*if\s*\(\$Ci\)\s*\{\s*@\(''-Offline''\)\s*\}\s*else\s*\{\s*@\(\)\s*\}') 'frontend/backend fixtures must receive -Offline only in CI mode'

# 真实 PocketBase 基线必须是硬门禁：缺工具/版本不符时失败，而不是 SKIP 或标绿。
Assert-True (-not ($source -match "Skip-Stage\s+'R3 real PocketBase")) 'real PocketBase baseline must not be skippable'
Assert-True ($source.Contains('this gate is not skippable')) 'real PocketBase baseline must fail closed when tooling is missing'
Assert-True ($baseline -match 'REQUIRED_PB_VERSION\s*=\s*"0\.22\.48"') 'real PocketBase baseline must pin PocketBase 0.22.48'
Assert-True ($baseline.Contains('此门禁不可跳过')) 'real PocketBase baseline must fail closed instead of skipping'

Write-Host 'PASS pre-deploy manifest includes every security regression stage (PB baseline not skippable)' -ForegroundColor Green
