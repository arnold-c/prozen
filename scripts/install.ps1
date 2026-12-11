# Standalone Windows installer for Prozen — zero Bun or Node.js required.
# Usage:
#   irm https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.ps1 | iex
#
# Optional environment variables:
#   PROZEN_VERSION      Specific tag to install (e.g. "v0.1.0"); defaults to latest release
#   PROZEN_INSTALL_DIR  Destination directory (default: "$HOME\.local\bin")
#   PROZEN_REPO         GitHub repository (default: "arnold-c/prozen")

$ErrorActionPreference = "Stop"

$Repo = if ($env:PROZEN_REPO) { $env:PROZEN_REPO } else { "arnold-c/prozen" }
$Version = if ($env:PROZEN_VERSION) { $env:PROZEN_VERSION } else { "latest" }
$InstallDir = if ($env:PROZEN_INSTALL_DIR) { $env:PROZEN_INSTALL_DIR } else { Join-Path $HOME ".local\bin" }

$Archive = "prozen-windows-x64.zip"
if ($Version -eq "latest") {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
} else {
    $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("prozen-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
    $ArchivePath = Join-Path $TmpDir $Archive
    $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"

    Write-Host "Downloading $Archive ($Version) from $Repo..."
    Invoke-WebRequest -Uri "$BaseUrl/$Archive" -OutFile $ArchivePath

    try {
        Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath
        $ExpectedLine = Get-Content $SumsPath | Where-Object { $_ -match "\s+\*?$([regex]::Escape($Archive))$" } | Select-Object -First 1
        if ($ExpectedLine) {
            $Expected = ($ExpectedLine -split "\s+")[0].ToLowerInvariant()
            $Actual = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($Actual -ne $Expected) {
                throw "SHA-256 mismatch for $Archive (expected $Expected, got $Actual)"
            }
        }
    } catch [System.Net.WebException] {
        Write-Warning "Could not download SHA256SUMS.txt; skipping checksum verification."
    }

    Expand-Archive -Path $ArchivePath -DestinationPath $TmpDir -Force
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

    $DestPath = Join-Path $InstallDir "prozen.exe"
    Move-Item -Path (Join-Path $TmpDir "prozen.exe") -Destination $DestPath -Force

    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $PathParts = if ($UserPath) { $UserPath -split ";" } else { @() }
    if ($PathParts -notcontains $InstallDir) {
        $NewPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
        [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
        $env:Path = "$env:Path;$InstallDir"
        Write-Host "Added $InstallDir to your user PATH (restart open terminals to pick it up)."
    }

    $InstalledVersion = & $DestPath --version 2>$null
    if (-not $InstalledVersion) { $InstalledVersion = "prozen" }
    Write-Host "Installed $InstalledVersion -> $DestPath"
} finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
}
