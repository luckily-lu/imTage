[CmdletBinding()]
param(
    [ValidateSet('Both', 'Windows', 'WindowsTensorRT', 'WindowsAmd', 'WindowsInstaller', 'Android')] [string]$Platform = 'Both',
    [string]$AndroidSdk,
    [string]$ModelDir,
    [string]$DesktopOutputDir,
    [string]$NativeLibraries,
    [string]$DirectMlWheel,
    [string]$MsvcRuntime,
    [string]$SigningKey,
    [string]$KeyAlias = 'androiddebugkey',
    [string]$Iscc,
    [string]$ReleaseTag,
    [string]$InstallerOutputDir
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
    if ($Platform -in 'Both','Windows','WindowsTensorRT','WindowsAmd','WindowsInstaller') {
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
        $cargoArgs = @('build','--locked','--release','--workspace','--bins')
        if ($buildTensorRt) {
            $cargoArgs += @('--features','imtage-app/rtx4070s,imtage-host/rtx4070s')
        }
        if ($Platform -eq 'WindowsInstaller') {
            $cargoArgs += @('--features','imtage-worker/model-consent')
        }
        Run cargo $cargoArgs
        foreach ($name in 'imtage','imtage-host','imtage-worker') {
            Stage (Get-Item (Join-Path $target "release/$name.exe")) $desktop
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
                Iscc = $Iscc; ReleaseTag = $ReleaseTag; OutputDir = $InstallerOutputDir
            }
            & (Join-Path $PSScriptRoot 'windows-installer/build.ps1') @installerArgs
        }
    }
    if ($Platform -in 'Both','Android') {
        if (!$AndroidSdk) { $AndroidSdk = Join-Path $root 'imTage-tools/imTage-android-sdk' }
        $sdk = (Resolve-Path $AndroidSdk).Path
        $toolsDir = Join-Path $sdk 'build-tools/36.0.0'
        $llvm = Join-Path $sdk 'ndk/28.2.13676358/toolchains/llvm/prebuilt/windows-x86_64'
        $target = Get-BuildDirectory (Join-Path $cache 'imTage-rust-android-target')
        BuildEnv CARGO_TARGET_DIR $target
        BuildEnv CC_aarch64_linux_android (Join-Path $llvm 'bin/aarch64-linux-android28-clang.cmd')
        BuildEnv CXX_aarch64_linux_android (Join-Path $llvm 'bin/aarch64-linux-android28-clang++.cmd')
        BuildEnv AR_aarch64_linux_android (Join-Path $llvm 'bin/llvm-ar.exe')
        BuildEnv CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER (Join-Path $llvm 'bin/clang.exe')
        BuildEnv CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS '-C link-arg=--target=aarch64-linux-android28 -C link-arg=-Wl,-z,max-page-size=16384'
        Run cargo @('build','--locked','--release','--target','aarch64-linux-android','-p','imtage-app','--lib')
        $out = Get-BuildDirectory (Join-Path $dist 'android-arm64')
        $tmp = Get-BuildDirectory (Join-Path $cache ('imTage-apk/' + [guid]::NewGuid()))
        $res = Get-BuildDirectory (Join-Path $tmp 'res/drawable-nodpi')
        Copy-Item -LiteralPath (Join-Path $root 'imTage-assets/imTage-icon.png') -Destination (Join-Path $res 'imtage.png')
        $objects = Join-Path $tmp 'resources.zip'
        $unsigned = Join-Path $tmp 'unsigned.apk'
        $aligned = Join-Path $tmp 'aligned.apk'
        $apk = Join-Path $out 'imTage-arm64-v8a.apk'
        $platformJar = Join-Path $sdk 'platforms/android-36/android.jar'
        $classes = Get-BuildDirectory (Join-Path $tmp 'classes')
        $src = Join-Path $PSScriptRoot 'app/android/org/imtage/gallery/GalleryActivity.java'
        Run javac @('-encoding','UTF-8','--release','8','-classpath',$platformJar,'-d',$classes,$src)
        $compiled = @(Get-ChildItem $classes -Recurse -Filter '*.class' | ForEach-Object FullName)
        Run (Join-Path $toolsDir 'd8.bat') (@('--min-api','28','--lib',$platformJar,'--output',$tmp) + $compiled)
        Run (Join-Path $toolsDir 'aapt2.exe') @('compile','--dir',(Join-Path $tmp 'res'),'-o',$objects)
        Run (Join-Path $toolsDir 'aapt2.exe') @('link','--manifest',(Join-Path $PSScriptRoot 'android/AndroidManifest.xml'),'-I',(Join-Path $sdk 'platforms/android-36/android.jar'),'-o',$unsigned,$objects)
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::Open($unsigned, 'Update')
        try {
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path $tmp 'classes.dex'),'classes.dex',[IO.Compression.CompressionLevel]::NoCompression)
            $lib = Join-Path $target 'aarch64-linux-android/release/libimtage_app.so'
            $libs = @($lib)
            $needed = & (Join-Path $llvm 'bin/llvm-readelf.exe') '-d' $lib
            if ($LASTEXITCODE -ne 0) { throw 'Failed to inspect native dependencies' }
            if ($needed -match 'libc\+\+_shared') { $libs += Join-Path $llvm 'sysroot/usr/lib/aarch64-linux-android/libc++_shared.so' }
            foreach ($native in $libs) {
                $entry = 'lib/arm64-v8a/' + [IO.Path]::GetFileName($native)
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$native,$entry,[IO.Compression.CompressionLevel]::NoCompression)
            }
        } finally { $archive.Dispose() }
        Run (Join-Path $toolsDir 'zipalign.exe') @('-P','16','-f','4',$unsigned,$aligned)
        $signArgs = @('sign','--ks-key-alias',$KeyAlias)
        if (!$SigningKey) {
            $SigningKey = Join-Path $cache 'imTage-android-user/debug.keystore'
            if (!(Test-Path -LiteralPath $SigningKey)) {
                [void](Get-BuildDirectory (Split-Path -Parent $SigningKey))
                Run keytool @('-genkeypair','-keystore',$SigningKey,'-alias',$KeyAlias,'-storepass','android','-keypass','android','-dname','CN=Android Debug,O=Android,C=US','-keyalg','RSA','-keysize','2048','-validity','10000')
            }
            $signArgs += @('--ks-pass','pass:android','--key-pass','pass:android')
        }
        Run (Join-Path $toolsDir 'apksigner.bat') ($signArgs + @('--ks',$SigningKey,'--out',$apk,$aligned))
        Run (Join-Path $toolsDir 'apksigner.bat') @('verify','--verbose',$apk)
        Run (Join-Path $toolsDir 'zipalign.exe') @('-c','-P','16','4',$apk)
        Write-Output $apk
    }
} finally {
    Pop-Location
    foreach ($entry in $previousEnv.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key,$entry.Value,'Process')
    }
}
