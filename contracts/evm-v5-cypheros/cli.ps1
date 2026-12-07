$ErrorActionPreference = 'Stop'

$repoRoot = $PSScriptRoot
$cliPath = Join-Path $repoRoot 'cli'
$outRoot = (New-Item -ItemType Directory -Path (Join-Path $repoRoot 'out') -Force).FullName
$output = Join-Path $outRoot 'windows-amd64'
$binPath = Join-Path $output 'bin'
$staging = Join-Path $outRoot ('.build-' + [guid]::NewGuid().ToString('N'))
$buildPath = Join-Path $staging 'bin'
$previous = Join-Path $staging 'previous'
$published = $false
$savedEnvironment = @{
    GOOS = $env:GOOS
    GOARCH = $env:GOARCH
    CGO_ENABLED = $env:CGO_ENABLED
}

# Serialize refreshes of the generated directory.
$lock = [IO.File]::Open((Join-Path $outRoot '.windows-amd64.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    New-Item -ItemType Directory -Path $staging | Out-Null
    New-Item -ItemType Directory -Path $buildPath | Out-Null
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    & go -C $cliPath build -mod=readonly -trimpath -o $buildPath ./cmd/...
    if ($LASTEXITCODE -ne 0) {
        throw "Windows amd64 build failed (exit code $LASTEXITCODE)."
    }

    $executables = @(Get-ChildItem -LiteralPath $buildPath -File -Filter '*.exe')
    if ($executables.Count -eq 0) {
        throw 'The Go build produced no Windows executables.'
    }

    New-Item -ItemType Directory -Path $output -Force | Out-Null
    if (Test-Path -LiteralPath $binPath) {
        [IO.Directory]::Move($binPath, $previous)
    }
    try {
        [IO.Directory]::Move($buildPath, $binPath)
        $published = $true
    }
    catch {
        if (Test-Path -LiteralPath $previous) {
            [IO.Directory]::Move($previous, $binPath)
        }
        throw
    }

    Write-Host "Built $($executables.Count) Windows amd64 executables in $binPath"
}
finally {
    try {
        foreach ($name in $savedEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
        }
        if ((Test-Path -LiteralPath $staging) -and ($published -or -not (Test-Path -LiteralPath $previous))) {
            $resolvedStaging = (Resolve-Path -LiteralPath $staging).ProviderPath
            if ((Split-Path -Parent $resolvedStaging) -ne $outRoot) {
                throw "Unexpected build staging path: $resolvedStaging"
            }
            Remove-Item -LiteralPath $resolvedStaging -Recurse -Force
        }
    }
    finally {
        $lock.Dispose()
    }
}
