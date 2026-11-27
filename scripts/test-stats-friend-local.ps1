#Requires -Version 5.1
param(
    [string]$PocketBasePath = (Join-Path $env:TEMP 'pb-0.22.21-track-a\pocketbase.exe'),
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http

$repoRoot = Split-Path -Parent $PSScriptRoot
$fixtureSource = Join-Path $repoRoot 'tests\frontend-backend\stats_friend_fixture.pb.js'
$hooksSource = Join-Path $repoRoot 'pb_hooks'
$migrationsSource = Join-Path $repoRoot 'pb_migrations'
$runRoot = Join-Path $env:TEMP ('blog-stats-friend-' + [Guid]::NewGuid().ToString('N'))
$process = $null
$previousMailHashSecret = [Environment]::GetEnvironmentVariable('MAIL_HASH_SECRET', 'Process')
$previousNoProxy = [Environment]::GetEnvironmentVariable('NO_PROXY', 'Process')
$previousNoProxyLower = [Environment]::GetEnvironmentVariable('no_proxy', 'Process')

function New-RandomSecret {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Get-FreeTcpPort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return ([Net.IPEndPoint]$listener.LocalEndpoint).Port
    } finally {
        $listener.Stop()
    }
}

function Assert-SafeRunRoot {
    $tempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
    $resolved = [IO.Path]::GetFullPath($runRoot)
    if (-not $resolved.StartsWith($tempRoot + '\blog-stats-friend-', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe stats/friend test root: $resolved"
    }
    return $resolved
}

function Install-PocketBase {
    if (Test-Path -LiteralPath $PocketBasePath -PathType Leaf) { return }
    if ($Offline) { throw "PocketBase binary is unavailable in offline mode: $PocketBasePath" }
    throw "PocketBase binary is unavailable; install the pinned 0.22.21 test binary first: $PocketBasePath"
}

function Invoke-WithNormalizedProcessEnvironment {
    param([Parameter(Mandatory)][scriptblock]$Action)
    $duplicates = [System.Collections.Generic.List[object]]::new()
    $groups = @{}
    foreach ($rawName in [Environment]::GetEnvironmentVariables('Process').Keys) {
        $name = [string]$rawName
        $folded = $name.ToUpperInvariant()
        if (-not $groups.ContainsKey($folded)) {
            $groups[$folded] = [System.Collections.Generic.List[string]]::new()
        }
        $groups[$folded].Add($name)
    }
    try {
        foreach ($group in $groups.Values) {
            if ($group.Count -lt 2) { continue }
            foreach ($name in $group) {
                $duplicates.Add([pscustomobject]@{
                    Name = $name
                    Value = [Environment]::GetEnvironmentVariable($name, 'Process')
                })
                [Environment]::SetEnvironmentVariable($name, $null, 'Process')
            }
            $canonical = @($group | Sort-Object)[0]
            $canonicalValue = @($duplicates | Where-Object { $_.Name -ieq $canonical })[0].Value
            [Environment]::SetEnvironmentVariable($canonical, $canonicalValue, 'Process')
        }
        return & $Action
    }
    finally {
        foreach ($entry in $duplicates) {
            [Environment]::SetEnvironmentVariable($entry.Name, $null, 'Process')
        }
        foreach ($entry in $duplicates) {
            [Environment]::SetEnvironmentVariable($entry.Name, $entry.Value, 'Process')
        }
    }
}

function Wait-Ready {
    param([Parameter(Mandatory)][int]$Port)
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) {
            $details = @(
                Get-Content -LiteralPath $stdoutPath -ErrorAction SilentlyContinue
                Get-Content -LiteralPath $stderrPath -ErrorAction SilentlyContinue
            ) -join [Environment]::NewLine
            throw "PocketBase exited early with code $($process.ExitCode): $details"
        }
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 1
            if ($response.StatusCode -eq 200) { return }
        } catch {}
        Start-Sleep -Milliseconds 150
    }
    throw 'Timed out waiting for PocketBase'
}

function Invoke-JsonRequest {
    param(
        [Parameter(Mandatory)][Net.Http.HttpClient]$Client,
        [Parameter(Mandatory)][string]$Method,
        [Parameter(Mandatory)][string]$Url,
        [hashtable]$Headers = @{},
        $Body = $null
    )

    $message = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::new($Method), $Url)
    try {
        foreach ($name in $Headers.Keys) {
            [void]$message.Headers.TryAddWithoutValidation($name, [string]$Headers[$name])
        }
        if ($null -ne $Body) {
            $json = $Body | ConvertTo-Json -Depth 10 -Compress
            $message.Content = [Net.Http.StringContent]::new($json, [Text.Encoding]::UTF8, 'application/json')
        }
        $response = $Client.SendAsync($message).GetAwaiter().GetResult()
        try {
            $raw = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            return [pscustomobject]@{
                Status = [int]$response.StatusCode
                Raw = $raw
                Json = if ($raw) { $raw | ConvertFrom-Json } else { $null }
            }
        } finally {
            $response.Dispose()
        }
    } finally {
        $message.Dispose()
    }
}

function Assert-Status {
    param($Response, [int]$Expected, [string]$Label)
    if ($Response.Status -ne $Expected) {
        $serverOutput = @(
            Get-Content -LiteralPath $stdoutPath -Tail 80 -ErrorAction SilentlyContinue
            Get-Content -LiteralPath $stderrPath -Tail 80 -ErrorAction SilentlyContinue
        ) -join [Environment]::NewLine
        throw "$Label expected HTTP $Expected, got $($Response.Status): $($Response.Raw) server=$serverOutput"
    }
}

function Assert-StaticContracts {
    $hookPath = Join-Path $hooksSource 'stats_track.pb.js'
    $libPath = Join-Path $hooksSource 'lib\stats_lib.js'
    $migrationPath = Join-Path $migrationsSource '20260718100000_extend_page_views_friend_target.pb.js'
    $geoMigrationPath = Join-Path $migrationsSource '20260726130000_add_page_views_geo.pb.js'
    $dashboardPath = Join-Path $repoRoot 'astro\src\components\stats\StatsDashboard.tsx'
    $statsServicePath = Join-Path $repoRoot 'astro\src\lib\services\statsService.ts'
    $baseServicePath = Join-Path $repoRoot 'astro\src\lib\services\baseService.ts'
    $analyticsTimePath = Join-Path $hooksSource 'lib\analytics_time.js'
    $analyticsContractPath = Join-Path $hooksSource 'lib\analytics_contract.js'
    $analyticsSchemaPath = Join-Path $hooksSource 'lib\analytics_schema.js'
    $analyticsRollupPath = Join-Path $hooksSource 'lib\analytics_rollup.js'
    $statsGeoPath = Join-Path $hooksSource 'lib\stats_geo.js'
    $clientIpPath = Join-Path $hooksSource 'lib\client_ip.js'
    $analyticsMigrationPath = Join-Path $migrationsSource '20261126183000_create_analytics_rollups.pb.js'
    $analyticsTestPath = Join-Path $repoRoot 'tests\frontend-backend\analytics_contract_test.cjs'
    foreach ($path in @($hookPath, $libPath, $migrationPath, $geoMigrationPath, $dashboardPath, $statsServicePath, $baseServicePath, $analyticsTimePath, $analyticsContractPath, $analyticsSchemaPath, $analyticsRollupPath, $statsGeoPath, $clientIpPath, $analyticsMigrationPath, $analyticsTestPath)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing stats/friend contract file: $path" }
    }

    $hook = Get-Content -Raw -Encoding UTF8 -LiteralPath $hookPath
    if ($hook -notmatch [regex]::Escape("'/api/friend-link-stats'")) { throw 'friend-link-stats route is not registered' }
    if ($hook -match 'visitor_hash\s*=\s*sha256') { throw 'stats hook privacy comment still claims raw sha256' }
    # Task 3：只允许一个调度入口，旧的无水位清理 cron 必须已删除。
    if ($hook -notmatch [regex]::Escape("cronAdd('analytics-daily-finalize'")) { throw 'analytics-daily-finalize cron is not registered' }
    if ($hook -match [regex]::Escape("cronAdd('page-views-retention-cleanup'")) { throw 'the legacy unguarded page-views-retention-cleanup cron must be removed' }
    if ($hook -notmatch [regex]::Escape("require(__hooks + '/lib/stats_lib.js').runAnalyticsDailyFinalize")) { throw 'cron callback must stay self-contained (require stats_lib inside the callback)' }
    if (@([regex]::Matches($hook, 'cronAdd\(')).Count -ne 1) { throw 'stats_track must register exactly one cron' }

    $lib = Get-Content -Raw -Encoding UTF8 -LiteralPath $libPath
    foreach ($marker in @(
        "mailCrypto.hashPrivate('stats-visitor-day'",
        "mailCrypto.hashPrivate('stats-rate-ip'",
        'status = "show" && url = {:target}',
        'INNER JOIN friend_links',
        "range: '30d'",
        '[stats][STATS_TRACK_SAVE_FAILED]',
        '[stats][STATS_QUERY_FAILED]',
        '[stats][FRIEND_STATS_QUERY_FAILED]',
        '[stats][STATS_RETENTION_FAILED]'
    )) {
        if ($lib -notmatch [regex]::Escape($marker)) { throw "Missing stats/friend marker: $marker" }
    }
    if ($lib -match 'X-Forwarded-For|X-Real-IP') { throw 'stats production code must only trust e.realIP()' }
    if ($lib -match "'tv:'\s*\+\s*ip") { throw 'stats rate bucket must not contain raw IP' }
    $logLines = @($lib -split '[\r\n]+' | Where-Object { $_ -match 'console\.error' })
    foreach ($line in $logLines) {
        foreach ($pattern in @(
            '\+\s*(?:error|err)\b',
            '(?:error|err)\.message',
            'JSON\.stringify\((?:error|err)\)',
            'String\((?:error|err)\)',
            '\$\{\s*(?:error|err)\b'
        )) {
            if ($line -match $pattern) { throw "stats logs include exception values: $line" }
        }
    }

    # Task 3：旧清理入口必须委托受保护实现，pipeline 必须先 backfill 再 retentionCleanup。
    $legacyStart = $lib.IndexOf('function retentionCleanup(')
    if ($legacyStart -lt 0) { throw 'stats_lib.retentionCleanup is missing' }
    $pipelineStart = $lib.IndexOf('function runAnalyticsDailyFinalize')
    if ($pipelineStart -lt 0 -or $pipelineStart -gt $legacyStart) { throw 'stats_lib.runAnalyticsDailyFinalize is missing' }
    $pipeline = $lib.Substring($pipelineStart, $legacyStart - $pipelineStart)
    $backfillAt = $pipeline.IndexOf('.backfill(')
    $retentionAt = $pipeline.IndexOf('.retentionCleanup(')
    if ($backfillAt -lt 0 -or $retentionAt -le $backfillAt) { throw 'daily pipeline must backfill before retention cleanup' }
    if ($pipeline.IndexOf('.message') -ge 0) { throw 'daily pipeline must not surface internal error messages' }
    if ($pipeline.IndexOf('globalThis[ANALYTICS_DAILY_LOCK_KEY] = false') -lt 0) { throw 'daily pipeline must release its in-process lock' }
    $legacy = $lib.Substring($legacyStart)
    if ($legacy.IndexOf("require('./analytics_rollup.js').retentionCleanup") -lt 0) { throw 'stats_lib.retentionCleanup must delegate to the guarded rollup cleanup' }
    if ($legacy.IndexOf('DELETE FROM page_views') -ge 0) { throw 'stats_lib.retentionCleanup must not DELETE raw rows directly' }

    $migration = Get-Content -Raw -Encoding UTF8 -LiteralPath $migrationPath
    foreach ($marker in @('idx_page_views_event_target_created', "name: 'target'", 'max: 500')) {
        if ($migration -notmatch [regex]::Escape($marker)) { throw "Missing target migration marker: $marker" }
    }

    $dashboard = Get-Content -Raw -Encoding UTF8 -LiteralPath $dashboardPath
    if ($dashboard -notmatch [regex]::Escape('useStats')) { throw 'StatsDashboard must load stats via the useStats hook' }
    if ($dashboard -match 'fetch\s*\(' -or $dashboard -match 'const\s+PB_URL') {
        throw 'StatsDashboard must not use raw fetch/PB_URL'
    }

    $statsService = Get-Content -Raw -Encoding UTF8 -LiteralPath $statsServicePath
    if ($statsService -notmatch [regex]::Escape("this.send<StatsData>('/api/blog-stats'")) {
        throw 'statsService must call /api/blog-stats via typed send'
    }

    $baseService = Get-Content -Raw -Encoding UTF8 -LiteralPath $baseServicePath
    foreach ($marker in @('getPocketBase', 'pb.send<R>(path, options)')) {
        if ($baseService -notmatch [regex]::Escape($marker)) { throw "Missing authenticated stats frontend marker: $marker" }
    }

    # Task 1 纯契约模块：必须存在、保持纯函数（无 PocketBase 全局、无进程时区、
    # 无 setDate 跨 DST、无原生数组方法），并暴露后续统计/图表共用的固定接口。
    $analyticsTime = Get-Content -Raw -Encoding UTF8 -LiteralPath $analyticsTimePath
    foreach ($marker in @(
        'function localDay',
        'function shiftDay',
        'function utcBoundary',
        'function rangeDayCount',
        'function windowForRange',
        'OFFSET_MINUTES = 8 * 60',
        'ALL_REQUIRES_SOURCE_MIN_DAY'
    )) {
        if ($analyticsTime -notmatch [regex]::Escape($marker)) { throw "Missing analytics time marker: $marker" }
    }
    if ($analyticsTime -match '\$app|\$security|\$http|__hooks|require\(') {
        throw 'analytics_time.js must stay pure (no PocketBase globals or imports)'
    }
    if ($analyticsTime -match '\bsetDate\s*\(') {
        throw 'analytics_time.js must not shift days with setDate across local DST'
    }
    if ($analyticsTime -match '\.(?:map|filter|forEach|reduce|some|every)\s*\(') {
        throw 'analytics_time.js must avoid native array methods for the PB JSVM'
    }

    $analyticsContract = Get-Content -Raw -Encoding UTF8 -LiteralPath $analyticsContractPath
    foreach ($marker in @(
        'function normalizeQuery',
        'function activeFilterCount',
        'function canCompareRaw',
        'function publicCountry',
        'function averageDaily',
        "'INVALID_RANGE'",
        "'INVALID_FILTER'",
        "'7d'",
        "'30d'",
        "'90d'",
        "'1y'",
        "'all'",
        "'post'",
        "'path'",
        "'referrer'",
        "'country'",
        "'region'",
        "'device'",
        "'desktop'",
        "'mobile'",
        "'tablet'",
        "'bot'"
    )) {
        if ($analyticsContract -notmatch [regex]::Escape($marker)) { throw "Missing analytics contract marker: $marker" }
    }
    if ($analyticsContract -notmatch [regex]::Escape("require('./analytics_time.js')")) {
        throw 'analytics_contract.js must reuse analytics_time.js instead of duplicating calendar math'
    }
    if ($analyticsContract -match '\$app|\$security|\$http|__hooks') {
        throw 'analytics_contract.js must stay pure (no PocketBase globals)'
    }
    if ($analyticsContract -match '\.(?:map|filter|forEach|reduce|some|every)\s*\(') {
        throw 'analytics_contract.js must avoid native array methods for the PB JSVM'
    }

    # Task 2：私有汇总 schema、可信地理采集与公开脱敏的静态契约。
    # 真实行为由 node scripts/test-analytics-local.mjs（隔离 PB 0.22.48）与
    # tests/frontend-backend/analytics_schema_fixture.pb.js 验证；这里只锁定
    # 关键实现标记不被静默删掉。
    $analyticsSchema = Get-Content -Raw -Encoding UTF8 -LiteralPath $analyticsSchemaPath
    foreach ($marker in @(
        'expectSchema',
        'analytics_daily',
        'analytics_daily_dimensions',
        'analytics_meta',
        'idx_page_views_event_created',
        'idx_page_views_post_event_created',
        'idx_page_views_visitor_path_created',
        "'resolved'",
        "'unavailable'",
        "'unresolved'",
        'unavailable',
        'cascadeDelete'
    )) {
        if ($analyticsSchema -notmatch [regex]::Escape($marker)) { throw "Missing analytics schema marker: $marker" }
    }
    if ($analyticsSchema -match '\$app|\$security|\$http|__hooks') {
        throw 'analytics_schema.js must stay pure (no PocketBase globals)'
    }

    $analyticsMigration = Get-Content -Raw -Encoding UTF8 -LiteralPath $analyticsMigrationPath
    foreach ($marker in @(
        'analytics_daily',
        'analytics_daily_dimensions',
        'analytics_meta',
        'cascadeDelete: false',
        "'CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_daily_day",
        'idx_page_views_event_created',
        'idx_page_views_post_event_created',
        'idx_page_views_visitor_path_created',
        "name: 'geo_status'",
        "name: 'post_id'"
    )) {
        if ($analyticsMigration -notmatch [regex]::Escape($marker)) { throw "Missing analytics migration marker: $marker" }
    }
    if ($analyticsMigration -notmatch [regex]::Escape('listRule = null')) {
        throw 'analytics collections must lock every API rule to null'
    }

    $statsGeo = Get-Content -Raw -Encoding UTF8 -LiteralPath $statsGeoPath
    foreach ($marker in @(
        "require('./client_ip.js').isTrustedPeer",
        'function statusFor',
        'function historicalStatus',
        "'esa_header'",
        "'geolite2'",
        'unavailable',
        'unresolved'
    )) {
        if ($statsGeo -notmatch [regex]::Escape($marker)) { throw "Missing stats_geo trusted-geo marker: $marker" }
    }
    if ($statsGeo -notmatch [regex]::Escape('trustedPeer(e)')) {
        throw 'stats_geo must gate ESA geo headers on a trusted TCP peer'
    }

    $clientIp = Get-Content -Raw -Encoding UTF8 -LiteralPath $clientIpPath
    if ($clientIp -notmatch [regex]::Escape('function isTrustedPeer(c)')) {
        throw 'client_ip.js must expose isTrustedPeer(c) for geo header gating'
    }

    foreach ($marker in @('function normalizePath', "normalizePath: normalizePath", "require('./analytics_schema.js')")) {
        if ($lib -notmatch [regex]::Escape($marker)) { throw "Missing stats_lib Task 2 marker: $marker" }
    }
    if ($lib -match 'regions: regionRaw') {
        throw 'public blog-stats must not rebuild geo.regions'
    }
    if ($lib -notmatch [regex]::Escape('analyticsContract.publicCountry')) {
        throw 'public geo.countries must reuse the tested publicCountry suppression'
    }
}

$resolvedRunRoot = Assert-SafeRunRoot
Install-PocketBase
if (-not (Test-Path -LiteralPath $fixtureSource -PathType Leaf)) { throw "Missing fixture: $fixtureSource" }

$port = Get-FreeTcpPort
$dataPath = Join-Path $resolvedRunRoot 'pb_data'
$hooksPath = Join-Path $resolvedRunRoot 'pb_hooks'
$libPath = Join-Path $hooksPath 'lib'
$migrationsPath = Join-Path $resolvedRunRoot 'pb_migrations'
New-Item -ItemType Directory -Force -Path $dataPath,$hooksPath,$libPath,$migrationsPath | Out-Null

foreach ($name in @(
    '20260629003000_create_friend_links.pb.js',
    '20260717120000_create_page_views.pb.js',
    '20260718100000_extend_page_views_friend_target.pb.js',
    '20260726130000_add_page_views_geo.pb.js'
)) {
    $source = Join-Path $migrationsSource $name
    if (Test-Path -LiteralPath $source -PathType Leaf) {
        Copy-Item -LiteralPath $source -Destination $migrationsPath -Force
    }
}
Copy-Item -LiteralPath (Join-Path $hooksSource 'stats_track.pb.js') -Destination $hooksPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\stats_lib.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\mail_crypto.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\client_ip.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\analytics_time.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\analytics_contract.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\analytics_schema.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\analytics_rollup.js') -Destination $libPath -Force
Copy-Item -LiteralPath (Join-Path $hooksSource 'lib\stats_geo.js') -Destination $libPath -Force
Copy-Item -LiteralPath $fixtureSource -Destination (Join-Path $hooksPath 'stats_friend_fixture.pb.js') -Force

[Environment]::SetEnvironmentVariable('MAIL_HASH_SECRET', (New-RandomSecret), 'Process')
[Environment]::SetEnvironmentVariable('NO_PROXY', '127.0.0.1,localhost', 'Process')
[Environment]::SetEnvironmentVariable('no_proxy', '127.0.0.1,localhost', 'Process')

$stdoutPath = Join-Path $resolvedRunRoot 'pocketbase.out.log'
$stderrPath = Join-Path $resolvedRunRoot 'pocketbase.err.log'

try {
    $arguments = @(
        'serve',
        "--dir=$dataPath",
        "--migrationsDir=$migrationsPath",
        "--hooksDir=$hooksPath",
        "--http=127.0.0.1:$port",
        '--dev=false'
    )
    $process = Invoke-WithNormalizedProcessEnvironment -Action {
        Start-Process -FilePath $PocketBasePath -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
    }
    Wait-Ready -Port $port

    $client = [Net.Http.HttpClient]::new()
    try {
        $baseUrl = "http://127.0.0.1:$port"
        $setup = Invoke-JsonRequest -Client $client -Method POST -Url "$baseUrl/api/test/stats-friend/setup"
        Assert-Status $setup 200 'fixture setup'
        $showUrl = [string]$setup.Json.showUrl
        $hiddenUrl = [string]$setup.Json.hiddenUrl
        $unknownUrl = [string]$setup.Json.unknownUrl

        $commonHeaders = @{ 'User-Agent' = 'StatsFixtureUA/1.0' }
        $invalidCases = @(
            @{ Label = 'empty target'; Target = ''; Expected = 400 },
            @{ Label = 'javascript target'; Target = 'javascript:alert(1)'; Expected = 400 },
            @{ Label = 'hidden target'; Target = $hiddenUrl; Expected = 400 },
            @{ Label = 'unknown target'; Target = $unknownUrl; Expected = 400 }
        )
        foreach ($case in $invalidCases) {
            $response = Invoke-JsonRequest -Client $client -Method POST -Url "$baseUrl/api/track-view" -Headers $commonHeaders -Body @{
                path = '/links'
                event = 'link_click'
                target = $case.Target
            }
            Assert-Status $response $case.Expected $case.Label
        }

        $valid = Invoke-JsonRequest -Client $client -Method POST -Url "$baseUrl/api/track-view" -Headers $commonHeaders -Body @{
            path = '/links'
            event = 'link_click'
            target = $showUrl
        }
        Assert-Status $valid 202 'visible friend target'

        $pageviews = @(
            @{ Path = '/hash-a'; Referrer = '' },
            @{ Path = '/hash-b'; Referrer = '' },
            @{ Path = '/ref-token'; Referrer = 'https://ref.example/path?token=must-not-persist#fragment' },
            @{ Path = '/ref-non-http'; Referrer = 'mailto:test@example.invalid' },
            @{ Path = '/ref-userinfo'; Referrer = 'https://user:pass@ref.example/private' },
            @{ Path = '/ref-control'; Referrer = ('https://ref.example/' + [char]1 + 'bad') }
        )
        foreach ($view in $pageviews) {
            $response = Invoke-JsonRequest -Client $client -Method POST -Url "$baseUrl/api/track-view" -Headers $commonHeaders -Body @{
                path = $view.Path
                event = 'pageview'
                target = $showUrl
                referrer = $view.Referrer
            }
            Assert-Status $response 202 "pageview $($view.Path)"
        }

        $aggregate = Invoke-JsonRequest -Client $client -Method GET -Url "$baseUrl/api/friend-link-stats"
        Assert-Status $aggregate 200 'friend-link aggregate'
        if ([string]$aggregate.Json.range -cne '30d') { throw "Unexpected friend range: $($aggregate.Raw)" }
        if ([string]$aggregate.Json.top[0].target -cne $showUrl -or [int]$aggregate.Json.top[0].clicks -ne 3) {
            throw "Unexpected friend Top 10: $($aggregate.Raw)"
        }
        if ($aggregate.Raw -match 'visitor_hash') { throw 'friend aggregate leaked visitor_hash' }

        # 旧 /api/blog-stats 真实路由契约：Task 1 只锁定现有行为，不改变取数口径。
        $legacyStats = Invoke-JsonRequest -Client $client -Method GET -Url "$baseUrl/api/blog-stats?geo=1"
        Assert-Status $legacyStats 200 'legacy blog-stats'
        if ([string]$legacyStats.Json.range -cne '30d') { throw "Unexpected legacy blog-stats range: $($legacyStats.Raw)" }
        if ($legacyStats.Raw -match 'visitor_hash') { throw 'legacy blog-stats leaked visitor_hash' }
        if ($null -ne $legacyStats.Json.detail) { throw "anonymous legacy blog-stats must not expose detail: $($legacyStats.Raw)" }
        foreach ($field in @('daily', 'topPages', 'topReferrers')) {
            if ($null -eq $legacyStats.Json.$field) { throw "legacy blog-stats is missing $($field): $($legacyStats.Raw)" }
        }
        $legacyDailyTotal = 0
        foreach ($entry in @($legacyStats.Json.daily)) { $legacyDailyTotal += [int]$entry.views }
        if ($legacyDailyTotal -ne [int]$legacyStats.Json.totalViews) {
            throw "legacy daily series must sum to totalViews: $($legacyStats.Raw)"
        }
        if ([int]$legacyStats.Json.totalViews -lt 6) {
            throw "legacy totalViews must include the posted pageviews: $($legacyStats.Raw)"
        }

        $legacy7d = Invoke-JsonRequest -Client $client -Method GET -Url "$baseUrl/api/blog-stats?range=7d"
        Assert-Status $legacy7d 200 'legacy blog-stats 7d'
        if ([string]$legacy7d.Json.range -cne '7d') { throw "Unexpected legacy 7d range: $($legacy7d.Raw)" }

        # 公开 geo 契约（Task 2 最终行为，直接断言，不再按迁移文件名分支）：
        #   * countries 只返回 { country, level }，level 仅 low/medium/high；
        #     不再读取任何 views / uniqueVisitors 等已删除的精确数字字段；
        #   * 整个列表不含任何数字，杜绝「总量 - 其他」差分；
        #   * 夹具种入的 CN 队列必须存在，且 5 次浏览按固定阈值属于 low；
        #   * 顺序固定按 country code 升序（不暴露同档国家的精确相对数量）；
        #   * regions 整体移除，公开响应不得出现 city。
        $geoCountries = @($legacyStats.Json.geo.countries)
        if ($geoCountries.Count -lt 1) { throw "public geo.countries must include seeded rows: $($legacyStats.Raw)" }
        $seenCodes = @()
        foreach ($country in $geoCountries) {
            $code = [string]$country.country
            if ($code -notmatch '^[A-Z]{2}$') {
                throw "public geo.country must be a 2-letter code, got '$code': $($legacyStats.Raw)"
            }
            if ($seenCodes -contains $code) { throw "public geo.countries must not repeat $code: $($legacyStats.Raw)" }
            $seenCodes += $code
            $level = [string]$country.level
            if (@('low', 'medium', 'high') -notcontains $level) {
                throw "public geo.level must be low/medium/high, got '$level': $($legacyStats.Raw)"
            }
            # DTO 恰好两个字段：出现 views / uniqueVisitors / city 都说明退回了精确值泄露。
            $unexpected = @($country.PSObject.Properties.Name | Where-Object { $_ -ne 'country' -and $_ -ne 'level' })
            if ($unexpected.Count -gt 0) {
                throw "public geo country must expose only country/level, got $($unexpected -join ','): $($legacyStats.Raw)"
            }
        }
        $geoBlob = ConvertTo-Json -InputObject $geoCountries -Compress -Depth 5
        if ($geoBlob -match '[0-9]') {
            throw "public geo.countries must not contain any numeric value: $geoBlob"
        }
        $cnCountries = @($geoCountries | Where-Object { [string]$_.country -ceq 'CN' })
        if ($cnCountries.Count -lt 1) {
            throw "public geo.countries must disclose the seeded CN cohort: $($legacyStats.Raw)"
        }
        if ([string]$cnCountries[0].level -cne 'low') {
            throw "seeded CN cohort (5 views) must be level low: $($legacyStats.Raw)"
        }
        $ordinal = [System.StringComparer]::Ordinal
        for ($index = 1; $index -lt $geoCountries.Count; $index++) {
            if ($ordinal.Compare([string]$geoCountries[$index - 1].country, [string]$geoCountries[$index].country) -gt 0) {
                throw "public geo.countries must be sorted by country code ascending (not by count): $($legacyStats.Raw)"
            }
        }
        $regionsProperty = $legacyStats.Json.geo.PSObject.Properties['regions']
        if ($null -ne $regionsProperty -and $null -ne $regionsProperty.Value -and @($regionsProperty.Value).Count -gt 0) {
            throw "public geo.regions must be removed after Task 2: $($legacyStats.Raw)"
        }
        if ($legacyStats.Raw -match '"city"') {
            throw "public geo must not expose city after Task 2: $($legacyStats.Raw)"
        }

        $inspect = Invoke-JsonRequest -Client $client -Method GET -Url "$baseUrl/api/test/stats-friend/inspect"
        Assert-Status $inspect 200 'fixture inspect'
        if ([string]$inspect.Json.code -cne 'PASS') { throw "Unexpected fixture result: $($inspect.Raw)" }
        if ([int]$inspect.Json.observed.geoSeedRows -ne 5) {
            throw "geo seed rows missing, public geo contract would be vacuous: $($inspect.Raw)"
        }

        Assert-StaticContracts
        Write-Host 'PASS stats/friend fixture: keyed identity, trusted IP, safe referrer, validated targets and 30-day Top 10' -ForegroundColor Green
    } finally {
        $client.Dispose()
    }
}
finally {
    if ($null -ne $process) {
        try {
            if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force }
            $process.WaitForExit()
        } catch {}
        $process.Dispose()
    }
    [Environment]::SetEnvironmentVariable('MAIL_HASH_SECRET', $previousMailHashSecret, 'Process')
    [Environment]::SetEnvironmentVariable('NO_PROXY', $previousNoProxy, 'Process')
    [Environment]::SetEnvironmentVariable('no_proxy', $previousNoProxyLower, 'Process')
    if (Test-Path -LiteralPath $resolvedRunRoot) {
        Remove-Item -LiteralPath $resolvedRunRoot -Recurse -Force
    }
}
