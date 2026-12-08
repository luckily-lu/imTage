<div align="center">

<img src="imTage-assets/imTage-icon.png" width="76" alt="imTage Logo" />

<h1>imTage</h1>

<p>
  <strong>Offline Library &amp; AI Tagging Workspace for Adult (NSFW) Images</strong><br />
  Zero-Copy Native Rust Indexing · Local CL Tagger v2 Auto-Tagging · Frosted-Glass Gallery &amp; Pure-Black Viewer<br />
  imTage is built for browsing and organizing adult image collections on your own computer. Automatic tagging and tag search are designed for these collections.
</p>

<p align="center">
  <img src="imTage-illustrate/badge-release.svg" alt="Release v1.1.5" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-stack.svg" alt="Engine Rust WebView2" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-gpu.svg" alt="DirectML AMD NVIDIA" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-offline.svg" alt="Windows x64 100% Offline" height="26" />&nbsp;
  <img src="imTage-illustrate/badge-license.svg" alt="License MIT" height="26" />
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong> &nbsp;|&nbsp;
  <a href="https://github.com/luckily-lu/imTage/releases/latest"><strong>Download Windows Installer (v1.1.5)</strong></a> ·
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#why-imtage">Why imTage</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#build-from-source">Build</a>
</p>

</div>

---

<a id="visual-tour"></a>

## Visual Tour

### Masonry Photo Wall × Pure-Black Photo Viewer

<table width="100%">
  <tr>
    <td colspan="2" align="center">
      <img src="imTage-illustrate/demo-gallery-viewer.gif" width="100%" alt="imTage masonry photo wall and pure-black viewer demo" />
      <sub><strong>From Gallery to Pure-Black Viewer</strong> · Smooth masonry browsing with single-click entry to the viewer &amp; tag sidebar</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/gallery-wall.webp" width="100%" alt="Masonry photo wall" />
      <sub><strong>Masonry Wall</strong> · Adjustable density, frosted header &amp; capsule dock</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/dark-viewer.webp" width="100%" alt="Pure-black photo viewer" />
      <sub><strong>Pure-Black Viewer</strong> · Cursor zoom, slideshow &amp; AI confidence sidebar</sub>
    </td>
  </tr>
</table>

- **Keyboard & Batch Ergonomics**: Sort by Latest / Relevance / Random, navigate with `↑` / `↓`, double-click and use `Shift` for batch favorites or recycling, and press `Ctrl+R` to refresh the current view.
- **Two-Layer Delete Protection**: Move items to the in-app recycle bin (`Delete`, undo with `Ctrl+Z`, originals untouched), or explicitly send files to the Windows Recycle Bin when ready.

### Liquid-Glass Filter × Two-Level Tag Workspace

<table width="100%">
  <tr>
    <td colspan="2" align="center">
      <img src="imTage-illustrate/demo-overview.gif" width="100%" alt="imTage liquid-glass tag filter popover and tag workspace demo" />
      <sub><strong>Live Filtering &amp; Taxonomy Drill-Down</strong> · Anchored liquid-glass filter popover and in-place tag workspace</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/tag-workspace.webp" width="100%" alt="Tag workspace categories" />
      <sub><strong>Tag Workspace</strong> · v3 category strip &amp; bilingual frosted tag cards</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="imTage-illustrate/tag-subcategories.webp" width="100%" alt="Multi-select subcategory filtering" />
      <sub><strong>Multi-Select Subcategories</strong> · In-place expansion with cinema spotlight</sub>
    </td>
  </tr>
</table>

- **Multi-Dimensional Filtering**: Combine include/exclude tags, folder scope, and live search across filenames, bilingual tags, and aliases.
- **Human Edits Always Win**: Manually added or blocked tags are never overwritten by AI re-runs and hold top priority when selecting representative tag covers.

---

<a id="why-imtage"></a>

## Why imTage

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <strong>Zero-Copy Indexing · 100% Offline Privacy</strong><br />
      Originals stay untouched in their real disk paths — each folder maps cleanly to a library directory with zero duplication. Indexing, thumbnails, and AI inference run strictly locally with no accounts, cloud uploads, or telemetry.
    </td>
    <td width="50%" valign="top">
      <strong>One-Click Local AI Tagging · AMD &amp; NVIDIA DirectML</strong><br />
      The single-file installer bundles CL Tagger v2 and a shared DirectML runtime that auto-selects your Direct3D 12 discrete GPU. The tagging queue supports adaptive <code>8 → 4 → 2 → 1</code> batch backoff.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>106,536 Distinct Tags with CL Tagger</strong><br />
      CL Tagger v2.00 covers image content, characters, source works, and more. In an NSFW library, you can browse generated tags by category, search in Chinese or English, and combine include and exclude filters to narrow down the results.
    </td>
    <td width="50%" valign="top">
      <strong>Tag Browsing in Million-Image Libraries</strong><br />
      Browsing stayed responsive in a test library of one million images after tags were injected. Browse by tag category or combine multiple include and exclude filters to narrow down the results.
    </td>
  </tr>
</table>

---

<a id="quick-start"></a>

## Quick Start

The single-file Windows installer includes the app, DirectML, and an encrypted copy of the model.

1. **Download the installer.** Get `imTage-Setup-x64-v1.1.5.exe` (about 1.93 GiB) from the [latest release](https://github.com/luckily-lu/imTage/releases/latest). The same page provides `SHA256SUMS.txt`.
2. **Install and run the GPU check.** Accept the **CL Tagger v2** model license and choose an install folder. Setup extracts and verifies the bundled model, installs the included DirectML runtime, and runs a GPU inference check.
3. **Import Folders**: Launch `imTage`, click **Import Folder**, and choose your local image directories to browse immediately.

> [!TIP]
> - **Offline setup.** Setup can run offline if WebView2 is already installed. It downloads the Microsoft runtime when needed.
> - **No-Model Mode**: Importing, masonry browsing, favorites, manual tagging, and recycle bin workflows all work without AI models configured.

| Requirement | Details |
| --- | --- |
| **OS** | Windows 10 / 11 (64-bit x64) |
| **UI Runtime** | Microsoft Edge WebView2 (pre-installed on Windows 11; bootstrapped automatically if missing) |
| **GPU (Recommended)** | Direct3D 12 capable AMD Radeon or NVIDIA GeForce discrete GPU (CUDA also supported in source/portable builds) |
| **Supported Formats** | Static `PNG`, `JPEG` (`.jpg` / `.jpeg`) |

---

<a id="ai-hardware"></a>

## AI Auto-Tagging & Hardware

- **Default Model**: [CL Tagger v2 (`cella110n/cl_tagger_v2`, `v2_00`)](https://huggingface.co/cella110n/cl_tagger_v2) (`model.onnx`, `model.onnx.data`, `model_vocabulary.json`), paired with the bundled Chinese vocabulary table at `imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv`.
- **GPU Runtime**: Driven by an isolated Rust ONNX Runtime worker (`imtage-worker.exe`), defaulting to shared AMD / NVIDIA DirectML (`directml-auto`); source and portable builds also support NVIDIA CUDA.
- **Model License**: CL Tagger v2 is independently licensed by **cella110n** under the [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md).

---

<a id="faq"></a>

## Scope & FAQ

<details>
<summary><strong>Which file formats are supported? Are videos or cloud sync planned?</strong></summary>

imTage focuses exclusively on local static images (`PNG` and `JPEG`). Video playback/transcoding, public internet hosting, and cloud sync are intentionally out of scope.

</details>

<details>
<summary><strong>What happens if I move, replace, or delete original files on disk?</strong></summary>

After adding, replacing, or removing files in Windows Explorer, open Settings → Library & Folders and rescan the affected folder to sync the index. If you have several folders, you can rescan them all from there.

</details>

<details>
<summary><strong>Will upgrading overwrite my library, favorites, or manual tags?</strong></summary>

No. Running a newer installer pre-fills your existing installation directory, verifies and reuses matching model files, and preserves your database, favorites, and manual tag edits.

</details>

<details>
<summary><strong>Can I browse my library from a phone over LAN?</strong></summary>

The Windows host includes LAN HTTPS sharing, UDP discovery, and one-time pairing codes. The companion Android arm64 client is built in-repo and currently awaits physical-device verification.

</details>

---

<a id="roadmap"></a>

## Roadmap

- [x] **Windows x64 Native Desktop App**: Masonry wall, two-level tag workspace, pure-black viewer, incremental rescan, and two-layer recycle bin
- [x] **Single-File Installer & Multi-Vendor GPU Tagging**: CL Tagger v2 + DirectML (AMD / NVIDIA auto-selection) + post-install self-check
- [x] **Dual-Channel Storage Pipeline**: `.pack` thumbnail archives + on-demand 300 MB LRU preview cache
- [ ] **Android arm64 LAN Companion App**: Complete real-device QA (LAN discovery, pairing/sync, touch gestures, and UI polish)

---

<a id="build-from-source"></a>

## Architecture & Build from Source

<details>
<summary><strong>Expand repository structure &amp; PowerShell build commands (for developers)</strong></summary>

### Repository Layout

- `imTage-src/imTage-rust/`: Rust workspace source
  - `app/`: Windows WebView2 desktop shell (embedded frontend) and Android native shell
  - `host/`: SQLite library index, `.pack` thumbnail store, on-demand preview cache, and HTTP/HTTPS API (see [host/README.md](imTage-src/imTage-rust/host/README.md))
  - `worker/`: CL Tagger v2 ONNX Runtime (DirectML / CUDA) inference worker
  - `client/`: LAN incremental sync and offline cache client library
  - `android/`: Android APK manifest configuration
  - `package.ps1`: Unified build script for Windows, DirectML, the Windows installer, and Android
- `imTage-assets/`: App icons, v3 tag categories, tag aliases, and CL Tagger v2 Chinese vocabulary

### Build Commands

From the repository root using PowerShell 7 with Rust / MSVC configured:

```powershell
# Build Windows x64 runtime bundle
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# Build Windows x64 DirectML runtime component (shared by AMD & NVIDIA)
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd

# Build the Windows installer with the model and DirectML (requires Inno Setup 7.1.1 x64)
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller

# Build Android arm64 APK (experimental)
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Android
```

Build outputs are written to `imTage-dist/` (git-ignored). See the [Host API Reference](imTage-src/imTage-rust/host/README.md) and the [Windows Installer and DirectML Guide](imTage-src/imTage-rust/windows-installer/README.md).

</details>

---

## Special Thanks

This app was made possible by [CL Tagger v2](https://huggingface.co/cella110n/cl_tagger_v2), the excellent tagging model trained by [cella110n](https://huggingface.co/cella110n). My sincere thanks to cella110n.

**[illuTag](https://github.com/YazawaSunrise/illuTag)** inspired the original design of imTage and gave me several important ideas for the project. Many thanks to its creator.

---

## License

- **imTage source code** is released under the [MIT License](LICENSE) (Copyright © 2026 luckily-lu).
- **CL Tagger v2.00** by [cella110n](https://huggingface.co/cella110n/cl_tagger_v2) is subject to the [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md). The free Windows installer includes it under the [author's specific permission](https://huggingface.co/cella110n/cl_tagger_v2/discussions/2). Setup displays the full license and requires acceptance before extracting or enabling the model.
- **ONNX Runtime DirectML** and other dependencies have their own licenses. The installer includes the applicable notices.
