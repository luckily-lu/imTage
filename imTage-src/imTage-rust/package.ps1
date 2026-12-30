[CmdletBinding()]
param(
    [ValidateSet('Windows', 'WindowsTensorRT', 'WindowsAmd', 'WindowsInstaller')] [string]$Platform = 'Windows',
    [string]$ModelDir,
    [string]$DesktopOutputDir,
    [string]$NativeLibraries,
    [string]$DirectMlWheel,
    [string]$MsvcRuntime,
    [string]$Iscc,
    [string]$ReleaseTag,
    [string]$InstallerOutputDir,
    [ValidateSet('Both', 'Full', 'NoModel')] [string]$InstallerVariant = 'Both'
)
$ErrorActionPreference = 'Stop'
if ($DesktopOutputDir) { $DesktopOutputDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DesktopOutputDir) }
if ($DirectMlWheel) { $DirectMlWheel = (Resolve-Path -LiteralPath $DirectMlWheel).Path }
if ($Platform -eq 'WindowsInstaller') {
    if ($ModelDir) { $ModelDir = (Resolve-Path -LiteralPath $ModelDir).Path }
    if ($Iscc) { $Iscc = (Get-Item -LiteralPath $Iscc).FullName }
    if ($InstallerOutputDir) { $InstallerOutputDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallerOutputDir) }
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$dist = Join-Path $root 'imTage-dist/rust'
$cache = Join-Path $root 'imTage-build-cache'
function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited $LASTEXITCODE" }
}
function Get-BuildDirectory([string]$Path) { (New-Item -Force -ItemType Directory -Path $Path).FullName }
function Stage([System.IO.FileInfo]$File, [string]$Directory) {
    $destination = Join-Path $Directory $File.Name
    if ((Test-Path -LiteralPath $destination) -and
        (Get-FileHash -LiteralPath $destination).Hash -eq (Get-FileHash -LiteralPath $File.FullName).Hash) { return }
    if (Test-Path -LiteralPath $destination) {
        $temporary = "$destination.$([guid]::NewGuid()).new"
        Copy-Item -LiteralPath $File.FullName -Destination $temporary
        Move-Item -LiteralPath $temporary -Destination $destination -Force
    } else {
        Copy-Item -LiteralPath $File.FullName -Destination $destination
    }
}

$previousEnv = @{}
function BuildEnv([string]$Name, [string]$Value) {
    if (!$previousEnv.ContainsKey($Name)) { $previousEnv[$Name] = [Environment]::GetEnvironmentVariable($Name,'Process') }
    [Environment]::SetEnvironmentVariable($Name,$Value,'Process')
}
Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Platform -in 'Windows','WindowsTensorRT','WindowsAmd','WindowsInstaller') {
        $buildDirectMl = $Platform -in 'WindowsAmd','WindowsInstaller'
        $buildTensorRt = $Platform -eq 'WindowsTensorRT'
        if ($buildTensorRt -and (!$NativeLibraries -or !(Test-Path -LiteralPath (Join-Path $NativeLibraries 'onnxruntime_providers_tensorrt.dll')))) {
            throw 'Pass -NativeLibraries with the tested TensorRT 10, CUDA and ONNX Runtime DLLs.'
        }
        $desktopName = if ($buildTensorRt) { 'windows-RTX-x64' } elseif ($buildDirectMl) { 'windows-DML-x64' } else { 'windows-x64' }
        $desktop = if ($DesktopOutputDir) { Get-BuildDirectory $DesktopOutputDir } elseif ($Platform -eq 'WindowsInstaller') {
            Get-BuildDirectory (Join-Path $cache 'windows-installer-staging')
        } else {
            Get-BuildDirectory (Join-Path $dist $desktopName)
        }
        $target = if ($env:CARGO_TARGET_DIR) {
            Get-BuildDirectory $env:CARGO_TARGET_DIR
        } else {
            Get-BuildDirectory (Join-Path $cache 'imTage-rust-target')
        }
        BuildEnv CARGO_TARGET_DIR $target
        $webDir = Join-Path $PSScriptRoot 'web'
        if (Test-Path -LiteralPath (Join-Path $webDir 'package.json')) {
            $pnpm = 'D:\Ai\Agent-Zone\env\node\pnpm-12.3.2\node_modules\pnpm\pnpm.exe'
            Push-Location -LiteralPath $webDir
            try {
                if (Test-Path -LiteralPath $pnpm) {
                    Run $pnpm @('run', 'build')
                } else {
                    Run npm @('run', 'build')
                }
            } finally {
                Pop-Location
            }
        }
        $cargoArgs = @('build','--locked','--release','--workspace','--bins')
        if ($buildTensorRt) {
            $cargoArgs += @('--features','imtage-app/rtx4070s,imtage-host/rtx4070s')
        }
        if ($Platform -eq 'WindowsInstaller') {
            $cargoArgs += @('--features','imtage-host/model-consent,imtage-worker/model-consent')
        }
        Run cargo $cargoArgs
        foreach ($name in 'imtage','imtage-host','imtage-worker') {
            Stage (Get-Item (Join-Path $target "release/$name.exe")) $desktop
        }
        $onlineTagsGz = Join-Path $root 'imTage-assets/imTage-online-tags.sqlite3.gz'
        if (Test-Path -LiteralPath $onlineTagsGz) {
            $dstGz = Join-Path $desktop 'online-tags.sqlite3.gz'
            if (!(Test-Path -LiteralPath $dstGz) -or
                (Get-FileHash -LiteralPath $dstGz).Hash -ne (Get-FileHash -LiteralPath $onlineTagsGz).Hash) {
                $tmpGz = "$dstGz.$([guid]::NewGuid()).new"
                Copy-Item -LiteralPath $onlineTagsGz -Destination $tmpGz
                Move-Item -LiteralPath $tmpGz -Destination $dstGz -Force
            }
        }
        if (!$MsvcRuntime) {
            $locator = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
            $vs = & $locator -latest -products '*' -requires 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' -property installationPath
            $MsvcRuntime = Get-ChildItem (Join-Path $vs 'VC/Redist/MSVC/*/x64/Microsoft.VC*.CRT') -Directory |
                Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
        }
        if (!$MsvcRuntime) { throw 'Pass -MsvcRuntime with the x64 Microsoft.VC*.CRT directory.' }
        foreach ($file in Get-ChildItem $MsvcRuntime -File -Filter '*.dll') { Stage $file $desktop }
        if ($buildDirectMl) {
            & (Join-Path $PSScriptRoot 'windows-amd/stage-runtime.ps1') `
                -Destination (Join-Path $desktop 'runtime-amd') `
                -DownloadDirectory (Join-Path $cache 'directml') `
                -Wheel $DirectMlWheel
        } else {
            $runtimeName = if ($buildTensorRt) { 'runtime-tensorrt' } else { 'runtime' }
            $runtime = Get-BuildDirectory (Join-Path $desktop $runtimeName)
            $models = Get-BuildDirectory (Join-Path $desktop 'models/cl')
            Stage (Get-Item (Join-Path $root 'imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv')) $models
            if (!$ModelDir) { $ModelDir = Join-Path $root 'imTage-models/imTage-cl-tagger-v2/v2_00' }
            foreach ($name in 'model.onnx','model.onnx.data','model_vocabulary.json') { Stage (Get-Item (Join-Path $ModelDir $name)) $models }
            if ($NativeLibraries) {
                foreach ($file in Get-ChildItem $NativeLibraries -File -Filter '*.dll') { Stage $file $runtime }
            } else {
                $packages = Join-Path $root 'imTage-tools/imTage-worker-venv/Lib/site-packages'
                if (Test-Path -LiteralPath $packages) {
                    foreach ($name in 'onnxruntime','onnxruntime_providers_shared','onnxruntime_providers_cuda') {
                        Stage (Get-Item (Join-Path $packages "onnxruntime/capi/$name.dll")) $runtime
                    }
                    foreach ($group in 'cublas','cuda_nvrtc','cuda_runtime','cudnn','cufft','curand','nvjitlink') {
                        foreach ($file in Get-ChildItem (Join-Path $packages "nvidia/$group/bin/*.dll") -File) { Stage $file $runtime }
                    }
                } elseif (!(Test-Path -LiteralPath (Join-Path $runtime 'onnxruntime.dll'))) {
                    throw 'Pass -NativeLibraries with the ONNX Runtime and CUDA DLL directory.'
                }
            }
        }
        if ($buildTensorRt) {
            $selection = Join-Path $desktop 'tag-backend.txt'
            if (!(Test-Path -LiteralPath $selection)) {
                Set-Content -Encoding ascii -LiteralPath $selection -Value 'tensorrt-mixed'
            }
            $localPort = Join-Path $desktop 'local-port.txt'
            if (!(Test-Path -LiteralPath $localPort)) {
                Set-Content -Encoding ascii -LiteralPath $localPort -Value '48763'
            }
            [void](Get-BuildDirectory (Join-Path $runtime 'engine-cache'))
        }
        Write-Output (Join-Path $desktop 'imtage.exe')
        if ($Platform -eq 'WindowsInstaller') {
            $installerArgs = @{
                DesktopDir = $desktop; ModelDir = $ModelDir
                Iscc = $Iscc; ReleaseTag = $ReleaseTag; OutputDir = $InstallerOutputDir; Variant = $InstallerVariant
            }
            & (Join-Path $PSScriptRoot 'windows-installer/build.ps1') @installerArgs
        }
    }
} finally {
    Pop-Location
    foreach ($entry in $previousEnv.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key,$entry.Value,'Process')
    }
}
