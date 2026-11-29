[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$Destination,
    [Parameter(Mandatory)] [string]$DownloadDirectory,
    [string]$Wheel
)
$ErrorActionPreference = 'Stop'

$wheelName = 'onnxruntime_directml-1.24.4-cp312-cp312-win_amd64.whl'
$wheelUrl = "https://files.pythonhosted.org/packages/88/ea/33814eb0ec96775eda4c1d30b0d86e91d7d2cd0d84c66d3915aef0e06fa3/$wheelName"
$expectedHash = 'f2ecb68b7b7b259d2ef3112ae760149f9b5a1e7c0fbb73d539da6250a648a614'
if (!$Wheel) {
    [void](New-Item -ItemType Directory -Force -Path $DownloadDirectory)
    $Wheel = Join-Path $DownloadDirectory $wheelName
    if (!(Test-Path -LiteralPath $Wheel -PathType Leaf)) {
        $download = "$Wheel.$([guid]::NewGuid()).download"
        Invoke-WebRequest -Uri $wheelUrl -OutFile $download
        if ((Get-FileHash -LiteralPath $download).Hash -ne $expectedHash) {
            throw "ONNX Runtime DirectML wheel hash mismatch: $download"
        }
        Move-Item -LiteralPath $download -Destination $Wheel
    }
}
$Wheel = (Resolve-Path -LiteralPath $Wheel).Path
if ((Get-FileHash -LiteralPath $Wheel).Hash -ne $expectedHash) {
    throw "Expected the pinned ONNX Runtime DirectML 1.24.4 Windows x64 wheel: $Wheel"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$payload = [ordered]@{
    'onnxruntime/capi/onnxruntime.dll'                  = 'onnxruntime.dll'
    'onnxruntime/capi/onnxruntime_providers_shared.dll' = 'onnxruntime_providers_shared.dll'
    'onnxruntime/capi/DirectML.dll'                     = 'DirectML.dll'
    'onnxruntime/LICENSE'                              = 'ONNXRuntime-LICENSE.txt'
    'onnxruntime/ThirdPartyNotices.txt'                  = 'ThirdPartyNotices.txt'
    'onnxruntime/Privacy.md'                            = 'Privacy.md'
}
[void](New-Item -ItemType Directory -Force -Path $Destination)
$archive = [IO.Compression.ZipFile]::OpenRead($Wheel)
try {
    foreach ($source in $payload.Keys) {
        $entry = $archive.GetEntry($source)
        if ($null -eq $entry) {
            throw "ONNX Runtime DirectML wheel entry missing: $source"
        }
        $target = Join-Path $Destination $payload[$source]
        $temporary = "$target.$([guid]::NewGuid()).new"
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $temporary)
        Move-Item -LiteralPath $temporary -Destination $target -Force
    }
} finally {
    $archive.Dispose()
}
