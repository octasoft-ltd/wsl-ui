# Used by src/test/e2e/benchmarks/idle.ts. The sampler lives outside the app
# process tree so its own CPU and memory are excluded.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Binary,
    [ValidateRange(5, 600)][int]$Seconds = 65
)
$ErrorActionPreference = 'Stop'
$expected = (Resolve-Path -LiteralPath $Binary).Path
$app = @(Get-Process -Name 'wsl-ui' | Where-Object { $_.Path -eq $expected })
if ($app.Count -ne 1) { throw 'Expected exactly one instance of the test binary' }
$rootId = $app[0].Id

function Get-DesktopSnapshot {
    $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,UserModeTime,KernelModeTime,PrivatePageCount,WorkingSetSize
    $tree = [Collections.Generic.HashSet[uint32]]::new()
    [void]$tree.Add($rootId)
    do {
        $before = $tree.Count
        foreach ($p in $all) {
            if ($tree.Contains($p.ParentProcessId)) { [void]$tree.Add($p.ProcessId) }
        }
    } until ($tree.Count -eq $before)
    $times = @{}
    $privateBytes = $workingSet = 0L
    foreach ($p in $all) {
        if (!$tree.Contains($p.ProcessId)) { continue }
        $times[$p.ProcessId] = [long]$p.UserModeTime + [long]$p.KernelModeTime
        $privateBytes += [long]$p.PrivatePageCount
        $workingSet += [long]$p.WorkingSetSize
    }
    if ($app[0].HasExited -or $times.Count -lt 2) { throw 'Test app or WebView2 exited during sampling' }
    [pscustomobject]@{
        IDs = $tree
        CPU = $times
        PrivateMiB = $privateBytes / 1MB
        WorkingSetMiB = $workingSet / 1MB
        Time = $watch.Elapsed.TotalSeconds
    }
}

function Get-DesktopSwitches($Tree) {
    # Raw context-switch counts are a scheduling proxy, not CPU wakeups.
    # Only compare threads present at both endpoints. Counter names are localized.
    $counts = @{}
    try {
        $counters = [Diagnostics.PerformanceCounterCategory]::new('Thread').ReadCategory()
        $ids = $counters['ID Process']
        foreach ($key in $ids.Keys) {
            if ($Tree.Contains($ids[$key].RawValue)) {
                $tid = $counters['ID Thread'][$key].RawValue
                $counts[$tid] = $counters['Context Switches/sec'][$key].RawValue
            }
        }
    } catch {
        Write-Verbose "Thread counters unavailable: $_"
    }
    return $counts
}

$watch = [Diagnostics.Stopwatch]::StartNew()
$initial = Get-DesktopSnapshot
$switches = Get-DesktopSwitches $initial.IDs
$switchStart = $watch.Elapsed.TotalSeconds
$samples = @(Get-DesktopSnapshot)
$cpu = 0L
do {
    Start-Sleep -Seconds 5
    $last = $samples[-1]
    $next = Get-DesktopSnapshot
    foreach ($id in $next.CPU.Keys) {
        if ($last.CPU.ContainsKey($id)) {
            $cpu += [Math]::Max(0L, $next.CPU[$id] - $last.CPU[$id])
        }
    }
    $samples += $next
    $elapsed = $next.Time - $samples[0].Time
} until ($elapsed -ge $Seconds)

$endSwitches = Get-DesktopSwitches $next.IDs
$switchDuration = $watch.Elapsed.TotalSeconds - $switchStart
$delta = 0L
$threads = 0
foreach ($tid in $endSwitches.Keys) {
    if ($switches.ContainsKey($tid)) {
        $threads++
        $delta += [Math]::Max(0L, $endSwitches[$tid] - $switches[$tid])
    }
}

[ordered]@{
    processStartMs = ([DateTimeOffset]$app[0].StartTime).ToUnixTimeMilliseconds()
    durationSec = [Math]::Round($elapsed, 1)
    samples = $samples.Count
    processCount = $next.CPU.Count
    cpuPercentOneCore = [Math]::Round($cpu / 1e5 / $elapsed, 2)
    meanPrivateMiB = [Math]::Round(($samples | Measure-Object PrivateMiB -Average).Average, 1)
    meanWorkingSetMiB = [Math]::Round(($samples | Measure-Object WorkingSetMiB -Average).Average, 1)
    matchingThreads = $threads
    switchesPerSec = if ($threads) { [Math]::Round($delta / $switchDuration, 1) } else { $null }
} | ConvertTo-Json -Compress
