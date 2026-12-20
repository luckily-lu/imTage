<div align="center">

<img src="imTage-assets/imTage-icon.png" width="76" alt="imTage" />

<h1>imTage</h1>

<p>
  <strong>Browse online. Organize locally.</strong><br />
  Save originals and tags from four sources. Browse, search and run AI tagging offline.
</p>

<p align="center">
  <a href="https://github.com/luckily-lu/imTage/releases" title="View published releases"><img src="imTage-illustrate/badge-release.svg" width="117" height="23" alt="Release v2.0.1" /></a>&nbsp;
  <a href="#build" title="Build from source"><img src="imTage-illustrate/badge-stack.svg" width="156" height="23" alt="Engine · Rust · WebView2" /></a>&nbsp;
  <a href="#start" title="Local AI requirements"><img src="imTage-illustrate/badge-gpu.svg" width="161" height="23" alt="DirectML · AMD · NVIDIA" /></a>&nbsp;
  <a href="#accounts" title="Offline features and network access"><img src="imTage-illustrate/badge-offline.svg" width="175" height="23" alt="Windows x64 · The local library works 100% offline" /></a>&nbsp;
  <a href="LICENSE" title="Read the source license"><img src="imTage-illustrate/badge-license.svg" width="101" height="23" alt="License · MIT" /></a>
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong> &nbsp;|&nbsp;
  <a href="https://github.com/luckily-lu/imTage/releases"><strong>Windows downloads</strong></a> &nbsp;
  <a href="#tour">Visual&nbsp;tour</a>&nbsp;·
  <a href="#start">Get&nbsp;started</a>&nbsp;·
  <a href="#accounts">Sources&nbsp;&amp;&nbsp;accounts</a>&nbsp;·
  <a href="#faq">FAQ</a>&nbsp;·
  <a href="#build">Build</a>
</p>

</div>

<a id="tour"></a>

<p align="center">
  <a href="imTage-illustrate/03-local-tags.webp">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="imTage-illustrate/03-local-tags.webp" />
      <img src="imTage-illustrate/03-local-tags.gif" width="780" alt="Filter a local collection by blue sky and explore two levels of tag categories" />
    </picture>
  </a>
</p>

<p align="center"><sub><strong>Filter by tag</strong> · The blue sky tag narrows 100 photos down to 31.</sub></p>

## From discovery to your library

Switch between **Online** and **Local** on the left of the bottom dock. Both modes share a viewer and settings. Each remembers your search and scroll position.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/01-online-search.gif"><img src="imTage-illustrate/01-online-search.gif" width="100%" alt="Browse Pixiv rankings, switch sources and search for a starry sky using Chinese tag suggestions" /></a><br />
      <strong>Search online</strong><br />
      <sub>Switch from Pixiv rankings to Safebooru and search for 星空.</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/02-view-and-save.gif"><img src="imTage-illustrate/02-view-and-save.gif" width="100%" alt="Compare two night skies, save the train image and open its local copy from the online gallery" /></a><br />
      <strong>Save the original</strong><br />
      <sub>Save the night train, then open its local copy from the same card.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/03-local-tags.webp"><img src="imTage-illustrate/03-local-tags.webp" width="100%" alt="The tag workspace with the sky and weather subcategory open" /></a><br />
      <strong>Tag categories</strong><br />
      <sub>Explore sky, weather and time under scenes and objects.</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="imTage-illustrate/04-local-viewer.webp"><img src="imTage-illustrate/04-local-viewer.webp" width="100%" alt="The local viewer shows the train image alongside source tags and AI confidence scores" /></a><br />
      <strong>Local viewer</strong><br />
      <sub>Zoom in and compare source tags with local AI predictions.</sub>
    </td>
  </tr>
</table>

When you save the night train image, imTage keeps its source tags. Add more tags with local AI, then search for both `train` and `starry_sky` across your downloads and existing folders.

### One work, multiple pages

- **Choose what to save.** Save the whole work by default, or open the page menu (选页保存) to save the current page, select several or fill in missing pages. Downloads continue when you switch to Local. Closing the window pauses them. Resume or retry in Download Manager (下载管理).
- **Pick up where you left off.** A multi-page work downloaded by imTage takes up one tile. Close it on page 7 and the tile shows page 7 the next time you visit. Open it to resume there. Images imported from existing folders stay separate.
- **Search across pages.** If page 2 has the `train` tag and page 7 has `starry_sky`, searching for both still finds the work. Excluding either tag removes the whole work from the results. Manual additions and blocks survive another AI tagging pass.

<a id="start"></a>

## Get started

Choose one **v2.0.1** installer from [GitHub Releases](https://github.com/luckily-lu/imTage/releases). Both checksums are in `SHA256SUMS.txt`.

- **Updating or using imTage without AI?** Get `imTage-Setup-NoModel-x64-v2.0.1.exe`. It supports fresh installs and updates. Select your existing folder to reuse the model without downloading it again.
- **Installing AI tagging for the first time or repairing the model?** Get `imTage-Setup-Full-x64-v2.0.1.exe`. It includes CL Tagger v2.00 and installs it after you accept the model license.

| Requirement | Details |
| --- | --- |
| System | Windows 10 or 11, x64. Setup downloads WebView2 if it is missing. |
| Images | The v2.0.1 installers support static JPEG, PNG and WebP up to 128 MiB and 100 megapixels per image. Windows builds from current source raise the limits for local baseline JPEG imports to 256 MiB and 300 megapixels. Limits for other formats and online saves are unchanged. Some animations can be previewed online. Saving the full animation is unsupported. |
| Local AI | Both installers include DirectML. Automatic tagging requires CL Tagger v2.00. We recommend an AMD or NVIDIA discrete GPU with Direct3D 12 support. |

1. **Open a local library.** imTage starts in Local mode. Drag a folder into the window or select one under Settings → Folders & Import (文件夹与导入). imTage indexes your originals in place.
2. **Try an online search.** Confirm network access the first time you switch to Online. Under Sources & Filters (图源与筛选), choose sources, ratings and whether to show AI-generated images. Some sources include adult content (NSFW). To follow the demo, select only the general rating (一般内容), choose Safebooru and search for `no_humans starry_sky`.
3. **Save the original.** Choose Save to Local (保存到本地). The first time, select a parent folder. imTage creates `imTageOL` inside it, stores originals by source and keeps the work details and source tags. Each saved page appears in your library without a manual rescan.
4. **Add AI tags.** Automatic tagging is off by default for `imTageOL`. Find it in Settings → AI Tagging (AI 标签标注) and select Tag (标注), or enable automatic tagging under Folders & Import. imTage gives source tags the same priority as manual tags. The model runs locally on each image, and the sidebar shows its confidence scores.

> Local use requires no site account. You can browse, mark favorites, edit tags and use the recycle bin without an AI model.

<a id="accounts"></a>

## Online sources and accounts

**Your local library works entirely offline.** Once the model is installed, AI tagging also runs offline. imTage asks for permission the first time you open Online mode.

| Source | What you can do |
| --- | --- |
| Pixiv | Browse public daily, weekly and monthly rankings without an account. Sign in for recommendations, recent works, search and artist galleries. |
| Danbooru | Search by tag, browse popular works and rankings, and optionally set a username and API key. |
| Yande.re | Browse high-resolution illustrations, search by tag and view rankings. |
| Safebooru | Browse general-rated images, check recent posts and search by tag. |

> [!IMPORTANT]
> **Pixiv bookmarks sync both ways.** Once you allow network access, enable Pixiv and sign in, sync can run in the background even while you are in Local mode. Existing local Pixiv favorites may sync to your account. New bookmarks created by imTage on Pixiv are **public** by default. Removing a favorite can also remove the bookmark. Once you set a save location, both public and private Pixiv bookmarks can trigger automatic downloads.
>
> To download without adding a favorite, use **Save to Local**. The heart saves and favorites a work. For the other three sources, favorites stay local.

Indexing, thumbnail generation and AI inference run on your computer. Online browsing sends queries and image requests to enabled sources. To personalize recommendations, imTage may send English tags derived from local favorites as search terms to Booru sites. These requests do not include local image files or file paths.

## Controls

| Action | Shortcut |
| --- | --- |
| Search the current view / refresh | `Ctrl+F` / `Ctrl+R`. Refresh reshuffles a random sort. |
| Select multiple items | Double-click to start selecting, then hold `Shift` to select a range. |
| Turn pages / jump between works | `←` / `→` for pages, `Ctrl+←` / `Ctrl+→` for works. |
| Inspect details | Zoom around the pointer with the wheel, drag to pan and double-click to toggle fit. |
| Toggle the tag panel / controls | `M` / `H` |
| Start a slideshow / pause or resume | `F5` / Space |
| Move to the in-app bin / undo | `Delete` / `Ctrl+Z`. Sending an item to the Windows Recycle Bin moves the original file on disk. |

<a id="faq"></a>

## FAQ

<details>
<summary>Why are only some pages saved?</summary>

Check the task in Download Manager. If you chose specific pages, use the option to save the remaining pages. If a download failed, retry just that page. You can open the pages that have already been saved.

</details>

<details>
<summary>How do I rescan, upgrade or back up my library?</summary>

After adding, moving or deleting files in Explorer, rescan the affected source in Settings → Folders & Import. When upgrading, keep the existing install location. Before a backup, quit the app and the tray host. Keep `imTage-rust-data`, the original files in your source folders and the entire `imTageOL` folder, including the hidden `.imtage` directory. Reimporting an intact `imTageOL` can rebuild work groups, reading positions and manual edits offline.

</details>

<details>
<summary>Can I access my library from a phone?</summary>

The Windows host supports HTTPS sharing over a LAN and one-time pairing codes under Storage & Sharing. The project currently provides no Android installer.

</details>

<a id="build"></a>

## Build from source

<details>
<summary>Rust workspace, Windows builds and model files</summary>

The [Rust workspace](imTage-src/imTage-rust/) contains the WebView2 desktop app (`app`), source adapters and downloads (`online`), the SQLite library and thumbnail store (`host`), the local inference process (`worker`) and the LAN client library (`client`).

Install Rust, MSVC and the Windows SDK. From the repository root, run the command for your target in PowerShell 7.

```powershell
# Windows x64 app
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform Windows

# Portable DirectML build for AMD and NVIDIA
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsAmd

# Build both installers. Requires the model files, original license and Inno Setup 7.1.1 x64.
pwsh -File ./imTage-src/imTage-rust/package.ps1 -Platform WindowsInstaller
```

Builds go to `imTage-dist/rust/` by default. For local AI in the portable build, place `model.onnx`, `model.onnx.data` and `model_vocabulary.json` in `models/cl/` next to the executable.

[Host API](imTage-src/imTage-rust/host/README.md) · [Installer and DirectML](imTage-src/imTage-rust/windows-installer/README.md) · [Chinese vocabulary for 106,536 tags](imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv)

</details>

## Acknowledgments

[illuTag](https://github.com/YazawaSunrise/illuTag) inspired the original design of imTage, and [PixOwO](https://github.com/Tumber-ZM/PixOwO) inspired the way it brings online browsing and local saving together. Our sincere thanks to the creators of both projects.

Thanks to Kelvin Zhang for [Glisse](https://github.com/0kzh/glisse). imTage adapts its liquid glass styling, navigation animations and switch interactions.

Thanks to [cella110n](https://huggingface.co/cella110n) for training [CL Tagger v2](https://huggingface.co/cella110n/cl_tagger_v2) and granting permission to distribute the model that powers local tagging in imTage.

## Licenses and demo images

- imTage source code is available under the [MIT License](LICENSE). Glisse also uses the MIT License. ONNX Runtime DirectML and other dependencies retain their respective licenses.
- CL Tagger v2.00 is covered by the [CL Tagger v2 Model License v1.0](https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md). The free Full installer for Windows includes it with the [author’s permission](https://huggingface.co/cella110n/cl_tagger_v2/discussions/2).
- The [night train](https://safebooru.org/index.php?page=post&s=view&id=4197114) and [twilight landscape](https://safebooru.org/index.php?page=post&s=view&id=4197925) in the demo come from Safebooru. Rights to the works shown remain with their respective owners.
