[CmdletBinding()]
param([ValidateSet('install', 'rollback-path')][string]$Action = 'install')

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$release = 'v24.22.3'
$base = "node-$release-win-x64"
$expectedHash = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
$setup = Join-Path $project '.runtime/windows-setup'
$container = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs/NodeJS-24'
$install = Join-Path $container $base
$binary = Join-Path $install 'node.exe'
$receipt = Join-Path $setup 'node-path.json'

function Publish-UserEnvironment {
    if (-not ('SynapseWindowsEnvironment' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SynapseWindowsEnvironment {
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
        string lParam, uint flags, uint timeout, out UIntPtr result);
}
'@
    }
    $messageResult = [UIntPtr]::Zero
    [void][SynapseWindowsEnvironment]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$messageResult)
}

$pathKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
try {
    $raw = [string]$pathKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $kind = if ($pathKey.GetValueNames() -contains 'Path') { $pathKey.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $entries = @($raw -split ';')
    if ($Action -eq 'rollback-path') {
        if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) { throw "No setup receipt: $receipt" }
        $record = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
        if (-not $record.pathAdded -or $record.nodeDirectory -ine $install) { throw 'The receipt does not record an entry added by this setup.' }
        $remaining = @($entries | Where-Object { $_ -ine $install }) -join ';'
        if ($raw -ne $remaining) {
            if (-not $record.originalPathExisted -and [string]::IsNullOrEmpty($remaining)) {
                $pathKey.DeleteValue('Path', $false)
            } else {
                $pathKey.SetValue('Path', $remaining, $kind)
            }
            Publish-UserEnvironment
        }
        Write-Output "Removed the added user PATH entry. Node files remain at $install"
        return
    }
    if (-not [Environment]::Is64BitOperatingSystem -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne 'X64') {
        throw 'This pinned installation package is for Windows x64.'
    }
    New-Item -Path $setup -ItemType Directory -Force | Out-Null
    $archive = Join-Path $setup "$base.zip"
    if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $expectedHash) {
        & curl.exe --fail --silent --show-error --location --ssl-revoke-best-effort --retry 2 --max-time 120 --output $archive "https://nodejs.org/dist/$release/$base.zip"
        if ($LASTEXITCODE -ne 0) { throw 'The official Node.js download failed.' }
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $expectedHash) { throw 'The archive SHA-256 does not match the pinned release.' }
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf) -and (Test-Path -LiteralPath $install)) {
        throw "An incomplete installation exists at $install"
    }
    if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) {
        [ordered]@{
            version = $release
            nodeDirectory = $install
            originalPathExisted = $pathKey.GetValueNames() -contains 'Path'
            originalPath = $raw
            originalPathType = $kind.ToString()
            pathAdded = $entries -notcontains $install
            packageSha256 = $expectedHash
        } | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8
    }
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
        Expand-Archive -LiteralPath $archive -DestinationPath $container
    }
    if ((& $binary --version) -ne $release -or $LASTEXITCODE -ne 0) { throw 'The extracted Node executable has an unexpected version.' }
    if ($entries -notcontains $install) {
        $separator = if ($raw.Length -eq 0 -or $raw.EndsWith(';')) { '' } else { ';' }
        $pathKey.SetValue('Path', ($raw + $separator + $install), $kind)
        Publish-UserEnvironment
    }
    Write-Output "Configured Node.js $release in the current user PATH."
    Write-Output "Node executable: $binary"
    Write-Output "Setup receipt: $receipt"
} finally {
    $pathKey.Dispose()
}
