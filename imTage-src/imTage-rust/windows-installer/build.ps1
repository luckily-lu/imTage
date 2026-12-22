[CmdletBinding()]
param(
    [string]$DesktopDir,
    [string]$BinaryDir,
    [string]$ModelDir,
    [string]$Iscc,
    [string]$OutputDir,
    [string]$ReleaseTag,
    [string]$InstallerCache,
    [ValidateSet('Both','Full','NoModel')] [string]$Variant = 'Both'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../../..").Path
$version = (Select-String -LiteralPath "$PSScriptRoot/../app/Cargo.toml" -Pattern '^version = "([0-9.]+)"$').Matches[0].Groups[1].Value
if (!$ReleaseTag) { $ReleaseTag = "v$version" }
if ($ReleaseTag -notmatch '^[A-Za-z0-9._-]+$') { throw 'Invalid release tag' }
if (!$DesktopDir) { $DesktopDir = "$root/imTage-build-cache/windows-installer-staging" }
if (!$BinaryDir) { $BinaryDir = $DesktopDir }
if (!$ModelDir) { $ModelDir = "$root/imTage-models/imTage-cl-tagger-v2/v2_00" }
if (!$Iscc) { $Iscc = "$root/imTage-tools/imTage-inno/compiler/ISCC.exe" }
if (!$OutputDir) { $OutputDir = "$root/imTage-dist/rust/installer/$ReleaseTag-$(Get-Date -Format yyyyMMdd-HHmmss)" }
$desktop = (Resolve-Path -LiteralPath $DesktopDir).Path
$binaries = (Resolve-Path -LiteralPath $BinaryDir).Path
$model = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ModelDir)
$compiler = (Get-Item -LiteralPath $Iscc).FullName
$out = [IO.Directory]::CreateDirectory($OutputDir).FullName
if (Get-ChildItem -LiteralPath $out -Force) { throw "Choose an empty output directory: $out" }
if (!$InstallerCache) { $InstallerCache = "$root/imTage-build-cache/installer" }
$scratch = [IO.Directory]::CreateDirectory("$InstallerCache/$([guid]::NewGuid())").FullName
$defines = [ordered]@{ AppVer=$version; Binaries=$binaries; Assets="$root/imTage-assets"; BuildDir=$scratch }
$webview = "$InstallerCache/MicrosoftEdgeWebview2Setup.exe"
if (!(Test-Path -LiteralPath $webview -PathType Leaf)) {
    $download = Join-Path $scratch 'MicrosoftEdgeWebview2Setup.exe'
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $download
    $webview = $download
}
$signature = Get-AuthenticodeSignature -FilePath $webview
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'Microsoft Corporation') {
    throw 'WebView2 bootstrapper is missing a valid Microsoft signature.'
}
$defines.WebViewSetup = (Get-Item -LiteralPath $webview).FullName
$invariant = [Globalization.CultureInfo]::InvariantCulture

# Never enumerate the live application's directory for packaging. It can hold a library and pairing data.
$crt = 'concrt140','msvcp140','msvcp140_1','msvcp140_2','msvcp140_atomic_wait','msvcp140_codecvt_ids','vccorlib140','vcruntime140','vcruntime140_1','vcruntime140_threads'
$directMlFiles = 'DirectML.dll','onnxruntime.dll','onnxruntime_providers_shared.dll','ONNXRuntime-LICENSE.txt','Privacy.md','ThirdPartyNotices.txt'
$modelHashes = @{
    'model.onnx' = '9cff358bebe593f7187969e952f5338b7258506856bdccc9f6afb391384130e6'
    'model.onnx.data' = '281ba888b39c6c9a4009c241d278f8ea87bfb56fed68241a94c588b93cb54e07'
    'model_vocabulary.json' = '638f2979e7d711f5403ddb1bbe5054004377239b7a5062b1ea95c4abb1479551'
}
function ConvertTo-RtfText([string]$Text) {
    [regex]::Replace($Text, '[\\{}]|[^\x20-\x7e]', {
        param($match)
        $code = [int]$match.Value[0]
        if ($code -ge 32 -and $code -le 126) { return '\' + $match.Value }
        if ($code -gt 32767) { $code -= 65536 }
        '\u{0}?' -f $code
    })
}

function Write-LicensePage([string]$Markdown, [string]$Destination) {
    $rtf = [Text.StringBuilder]::new('{\rtf1\ansi\uc1\deff0{\fonttbl{\f0\fnil Segoe UI;}}' + [Environment]::NewLine)
    foreach ($line in ($Markdown -split '\r?\n')) {
        if ($line -match '^\s*(---)?\s*$') { continue }
        $text = $line.TrimEnd().TrimEnd('\')
        $style = '\pard\plain\f0\fs21\sa105'
        if ($text -match '^(#{1,4}) (.+)$') {
            $style = if ($Matches[1].Length -eq 1) { '\pard\plain\f0\b\fs30\sb150\sa130' } else { '\pard\plain\f0\b\fs24\sb140\sa100' }
            $text = $Matches[2]
        } elseif ($text -match '^(> | *)- (.+)$') {
            $style += '\li240\fi-160'
            $text = ([char]0x2022).ToString() + ' ' + $Matches[2]
        } elseif ($text.StartsWith('> ')) {
            $style += '\li180'
            $text = $text.Substring(2)
        }
        $text = [regex]::Replace($text, '\[([^\]]+)\]\((https?://[^)\s]+)\)', {
            param($link)
            $title = $link.Groups[1].Value
            $url = $link.Groups[2].Value
            if ($title -eq $url) { return $url }
            "$title ($url)"
        })
        [void]$rtf.Append($style + ' ')
        foreach ($fragment in [regex]::Split($text, '(\*\*[^*]+\*\*)')) {
            if ($fragment.StartsWith('**') -and $fragment.EndsWith('**') -and $fragment.Length -gt 4) {
                [void]$rtf.Append('{\b ' + (ConvertTo-RtfText ($fragment.Substring(2, $fragment.Length - 4))) + '}')
            } else {
                [void]$rtf.Append((ConvertTo-RtfText $fragment))
            }
        }
        [void]$rtf.AppendLine('\par')
    }
    [void]$rtf.Append('}')
    [IO.File]::WriteAllText($Destination, $rtf.ToString(), [Text.Encoding]::ASCII)
}

$defines.GraphHash = $modelHashes['model.onnx']
$defines.WeightsHash = $modelHashes['model.onnx.data']
$defines.VocabHash = $modelHashes['model_vocabulary.json']
$license = Get-Item -LiteralPath (Join-Path (Split-Path -Parent $model) 'LICENSE.md')
$defines.LicenseHash = (Get-FileHash -LiteralPath $license.FullName).Hash.ToLowerInvariant()
if ($defines.LicenseHash -ne '8251b26d8ffa77f159465216715f2f43bd06a28b9ef3c996f8c2cfcfca75cd69') { throw 'Model license differs from the reviewed copy; review before building.' }
# Consent stays tied to the reviewed upstream document, including for upgrades.
$original = [IO.File]::ReadAllText($license.FullName)
$english = $original.IndexOf('# English Version (Reference Translation)', [StringComparison]::Ordinal)
if ($english -lt 0) { throw 'English license section missing' }
$chinese = [IO.File]::ReadAllText("$PSScriptRoot/model-license-zh.md").Trim()
foreach ($section in 0..9) {
    if (!$chinese.Contains("## 第 $section 条")) { throw "Missing Chinese license section $section" }
}
$header = @'
# CL Tagger v2 Model License v1.0
Licensor: cella110n · Effective Date: 2026-06-14
Governing Law: Laws of Japan · Jurisdiction: Osaka District Court, Japan
The author provides Japanese and English versions. In case of discrepancies, the Japanese original prevails.
'@
$licensePage = $chinese + "`n`n" + $header + "`n" + $original.Substring($english)
$licensePage += "`n`nOfficial repository https://huggingface.co/cella110n/cl_tagger_v2`nimTage MIT https://github.com/luckily-lu/imTage/blob/main/LICENSE"
[IO.File]::WriteAllText("$scratch/model-license.txt", $licensePage, [Text.UTF8Encoding]::new($true))
Write-LicensePage $licensePage "$scratch/model-license.rtf"
$runtimeBytes = 0L
$runtimeEntries = foreach ($name in $directMlFiles) {
    $file = Get-Item -LiteralPath "$desktop/runtime-amd/$name"
    $runtimeBytes += $file.Length
    'Source: "' + $file.FullName + '"; DestDir: "{app}\runtime-directml"; Flags: ignoreversion'
}
$runtimeEntries | Set-Content -LiteralPath "$scratch/directml.iss" -Encoding utf8BOM
$defines.DirectMLDisplay = ($runtimeBytes / 1MB).ToString('0.00', $invariant) + ' MiB'
$dictionary = Get-Item -LiteralPath "$root/imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv"
$defines.Dictionary = $dictionary.FullName
$mit = Get-Item -LiteralPath "$root/LICENSE"
$defines.MitLicense = $mit.FullName
$programBytes = (Get-Item -LiteralPath "$scratch/model-license.txt").Length + $dictionary.Length + $mit.Length + (Get-Item -LiteralPath "$root/imTage-assets/imTage-icon.ico").Length
foreach ($name in 'imtage','imtage-host','imtage-worker') {
    $programBytes += (Get-Item -LiteralPath "$binaries/$name.exe").Length
}
$crtEntries = foreach ($name in $crt) {
    $dll = Get-Item -LiteralPath "$desktop/$name.dll"
    $programBytes += $dll.Length
    'Source: "' + $dll.FullName + '"; DestDir: "{app}"; Flags: ignoreversion'
}
$crtEntries | Set-Content -LiteralPath "$scratch/crt.iss" -Encoding utf8BOM
[IO.File]::WriteAllText("$scratch/tag-backend.txt", 'directml-auto')
$candidate = [IO.Directory]::CreateDirectory("$scratch/compiled").FullName
$variants = switch ($Variant) {
    'Both' { 'NoModel'; 'Full' }
    'Full' { 'Full' }
    'NoModel' { 'NoModel' }
}
# Compile both variants from the same allowlisted binaries. Keep the model
# password and archive out of the NoModel manifest as well as its executable.
$checksums = foreach ($kind in $variants) {
    $manifest = [ordered]@{}
    foreach ($entry in $defines.GetEnumerator()) { $manifest[$entry.Key] = $entry.Value }
    $manifest.SetupBaseName = "imTage-Setup-$kind-x64-v$version"
    $installedBytes = $programBytes + $runtimeBytes
    if ($kind -eq 'Full') {
        $modelBytes = 0L
        foreach ($name in $modelHashes.Keys) {
            $file = Get-Item -LiteralPath "$model/$name"
            if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne $modelHashes[$name]) { throw "Unexpected v2_00 file: $name" }
            $modelBytes += $file.Length
        }
        $manifest.ModelArchiveSize = $modelBytes.ToString($invariant)
        $manifest.ModelDisplay = ($modelBytes / 1GB).ToString('0.00', $invariant) + ' GiB'
        $payload = Join-Path $scratch 'model-payload.zip'
        $manifest.ModelPassword = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        $tar = Join-Path $env:SystemRoot 'System32/tar.exe'
        Write-Host 'Packing the embedded AES-256 model archive'
        & $tar -cf $payload --format zip --options 'zip:encryption=aes256,zip:compression=deflate' --passphrase $manifest.ModelPassword -C $model model.onnx model.onnx.data model_vocabulary.json | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Windows tar could not create the encrypted ZIP ($LASTEXITCODE)" }
        $payloadBytes = (Get-Item -LiteralPath $payload).Length
        if ($payloadBytes -ge 2GB) { throw 'Encrypted model exceeds 2 GiB' }
        $manifest.ModelPayloadBytes = $payloadBytes.ToString($invariant)
        $installedBytes += $modelBytes
        $manifest.InstalledSize = ($installedBytes / 1GB).ToString('0.00', $invariant) + ' GiB'
    } else {
        $manifest.NoModel = '1'
        $manifest.InstalledSize = ($installedBytes / 1MB).ToString('0.0', $invariant) + ' MiB'
    }
    $manifestPath = "$scratch/components-$kind.iss"
    $manifest.GetEnumerator() | ForEach-Object { '#define ' + $_.Key + ' "' + $_.Value + '"' } | Set-Content -LiteralPath $manifestPath -Encoding utf8BOM
    Write-Host "Build manifest: $manifestPath"
    & $compiler /Q "/O$candidate" "/DBuildManifest=$manifestPath" "$PSScriptRoot/setup.iss" | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed ($LASTEXITCODE); prepared components: $scratch" }
    $built = Get-Item -LiteralPath "$candidate/$($manifest.SetupBaseName).exe"
    if ($built.Length -ge 2GB) { throw "Installer exceeds the 2 GiB per-asset limit: $($built.FullName)" }
    Write-Host "Built $($built.Name) ($($built.Length) bytes)"
    (Get-FileHash -LiteralPath $built.FullName).Hash.ToLowerInvariant() + '  ' + $built.Name
}
# Publish the set only after every requested installer compiled successfully.
$checksums | Set-Content -LiteralPath "$candidate/SHA256SUMS.txt" -Encoding ascii
foreach ($file in Get-ChildItem -LiteralPath $candidate -File) {
    Move-Item -LiteralPath $file.FullName -Destination $out
    Write-Output (Join-Path $out $file.Name)
}
