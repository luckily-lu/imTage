#include BuildManifest
#define WindowsAppId "imTage.Windows.x64"
#ifdef IsolatedSmoke
#define DesktopShortcut "{app}\qa-shortcuts\Desktop\imTage"
#define StartMenuShortcut "{app}\qa-shortcuts\Start Menu\imTage"
#else
#define DesktopShortcut "{userdesktop}\imTage"
#define StartMenuShortcut "{group}\imTage"
#endif

[Setup]
AppId={#WindowsAppId}
AppName=imTage
AppVersion={#AppVer}
VersionInfoVersion={#AppVer}
AppPublisher=luckily-lu
AppPublisherURL=https://github.com/luckily-lu/imTage
DefaultDirName={userpf}\imTage
DefaultGroupName=imTage
PrivilegesRequired=lowest
SetupArchitecture=x64
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
OutputBaseFilename={#SetupBaseName}
SetupIconFile={#Assets}\imTage-icon.ico
UninstallDisplayIcon={app}\imTage.ico
WizardStyle=modern dynamic windows11
WizardSizePercent=122,127
WizardImageFile={#Assets}\imTage-icon.png
WizardSmallImageFile={#Assets}\imTage-icon.png
DisableStartupPrompt=yes
DisableProgramGroupPage=yes
UsePreviousGroup=no
DisableWelcomePage=no
DisableDirPage=no
AppendDefaultDirName=no
AllowNoIcons=yes
LicenseFile={#BuildDir}\model-license.rtf
ArchiveExtraction=full
Compression=lzma2/fast
ExtraDiskSpaceRequired={#ModelPayloadBytes}
RestartApplications=no
SetupLogging=yes
#ifdef IsolatedSmoke
Uninstallable=no
UsePreviousAppDir=no
#endif

[Languages]
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
zh.WelcomeLabel1=安装 imTage
zh.WizardLicense=模型许可
zh.LicenseLabel=CL Tagger v2 的作者 cella110n 提供了以下许可。
zh.LicenseLabel3=请阅读原文并确认是否同意。
zh.WizardSelectDir=安装位置
zh.SelectDirDesc=选择保存应用和打标组件的文件夹。
zh.ButtonWizardBrowse=浏览(&R)…
zh.WizardReady=确认安装
zh.ReadyLabel1=请确认安装位置和随附组件。
zh.ButtonInstall=开始安装(&I)
zh.WizardInstalling=正在安装 imTage
zh.InstallingLabel=安装器正在准备应用、模型和运行库。
zh.StatusExtractFiles=正在解压并写入文件…
zh.FinishedHeadingLabel=安装完成
zh.ExitSetupTitle=退出安装
zh.ExitSetupMessage=imTage 尚未安装完成。退出后，可以重新运行安装器。%n%n现在退出吗？

[Files]
Source: "{#WebViewSetup}"; Flags: dontcopy
Source: "{#Binaries}\imtage-worker.exe"; DestDir: "{app}"; Flags: ignoreversion
#include BuildDir + "\crt.iss"
Source: "{#Binaries}\imtage.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Binaries}\imtage-host.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Assets}\imTage-icon.ico"; DestDir: "{app}"; DestName: "imTage.ico"; Flags: ignoreversion
Source: "{#BuildDir}\model-license.txt"; DestDir: "{app}\licenses"; DestName: "CL-Tagger-v2.txt"; Flags: ignoreversion
Source: "{#MitLicense}"; DestDir: "{app}\licenses"; DestName: "imTage-MIT.txt"; Flags: ignoreversion
Source: "{#Dictionary}"; DestDir: "{app}\models\cl"; Flags: ignoreversion
#include BuildDir + "\directml.iss"
Source: "{#BuildDir}\model-payload.zip"; DestDir: "{tmp}"; Flags: nocompression deleteafterinstall; Check: NeedsModel
Source: "{tmp}\model-payload.zip"; DestDir: "{app}\models\cl"; ExtractArchivePassword: "{code:ModelPassword}"; ExternalSize: {#ModelArchiveSize}; Flags: external extractarchive ignoreversion; Check: NeedsModel
Source: "{#BuildDir}\tag-backend.txt"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: RecordModelConsent

[UninstallDelete]
Type: files; Name: "{app}\licenses\model-consent.txt"

[Icons]
Name: "{#DesktopShortcut}"; Filename: "{app}\imtage.exe"; WorkingDir: "{app}"; IconFilename: "{app}\imTage.ico"; AppUserModelID: "{#WindowsAppId}"
Name: "{#StartMenuShortcut}"; Filename: "{app}\imtage.exe"; WorkingDir: "{app}"; IconFilename: "{app}\imTage.ico"; AppUserModelID: "{#WindowsAppId}"

[Run]
Filename: "{app}\imtage.exe"; Description: "打开 imTage"; Flags: postinstall nowait skipifsilent; Check: CanOpenApp

[Code]
var
  ProbeError: String;
  CheckedModelDir: String;
  FetchModel: Boolean;
  ReadyPath: TNewEdit;

function InitializeSetup: Boolean;
begin
  Result := (not WizardSilent) or (ExpandConstant('{param:ACCEPTMODELLICENSE|0}') = '1');
  if not Result then
    Log('Silent install requires explicit /ACCEPTMODELLICENSE=1.');
end;

function ModelLicenseAccepted: Boolean;
begin
  if WizardSilent then
    Result := ExpandConstant('{param:ACCEPTMODELLICENSE|0}') = '1'
  else
    Result := WizardForm.LicenseAcceptedRadio.Checked;
end;

function ModelPassword(Param: String): String;
begin
  if not ModelLicenseAccepted then
    RaiseException('必须先明确同意 CL Tagger v2 模型许可。');
  Result := '{#ModelPassword}';
end;

function MatchesFile(Path, Expected: String): Boolean;
begin
  Result := FileExists(Path) and (CompareText(GetSHA256OfFile(Path), Expected) = 0);
end;

function ModelMatches(Dir: String): Boolean;
begin
  Result := MatchesFile(Dir + 'model.onnx', '{#GraphHash}') and
    MatchesFile(Dir + 'model_vocabulary.json', '{#VocabHash}') and
    MatchesFile(Dir + 'model.onnx.data', '{#WeightsHash}');
end;

function NeedsModel: Boolean;
var
  Dir: String;
begin
  Dir := ExpandConstant('{app}\models\cl\');
  if Dir <> CheckedModelDir then begin
    CheckedModelDir := Dir;
    try
      FetchModel := not ModelMatches(Dir);
    except
      FetchModel := True;
      Log('Model reuse check: ' + GetExceptionMessage);
    end;
    if not FetchModel then Log('Reusing SHA-256 verified installed model.');
  end;
  Result := FetchModel;
end;

procedure RecordModelConsent;
begin
  if not ModelLicenseAccepted then
    RaiseException('必须先明确同意 CL Tagger v2 模型许可。');
  if FetchModel and not ModelMatches(ExpandConstant('{app}\models\cl\')) then
    RaiseException('随附的 CL Tagger v2 模型 SHA-256 校验失败。');
  if not SaveStringToFile(ExpandConstant('{app}\licenses\model-consent.txt'), '{#LicenseHash}', False) then
    RaiseException('无法记录 CL Tagger v2 模型许可同意。');
end;

procedure LayoutIntro(Image: TBitmapImage; Heading, Body: TNewStaticText);
var
  Margin, BodyWidth: Integer;
begin
  Margin := ScaleX(36);
  BodyWidth := Heading.Parent.ClientWidth - 2 * Margin;
  Image.Anchors := [akLeft, akTop];
  Image.SetBounds(Margin, ScaleY(30), ScaleX(60), ScaleX(60));
  Image.Stretch := True;
  Heading.Anchors := [akLeft, akTop, akRight];
  Heading.AutoSize := False;
  Heading.Font.Name := 'Microsoft YaHei UI';
  Heading.Font.Size := 23;
  Heading.Font.Style := [fsBold];
  Heading.SetBounds(Margin, ScaleY(107), BodyWidth, ScaleY(43));
  Body.Anchors := [akLeft, akTop, akRight];
  Body.AutoSize := False;
  Body.WordWrap := True;
  Body.Font.Name := 'Microsoft YaHei UI';
  Body.Font.Size := 10;
  Body.SetBounds(Margin, ScaleY(162), BodyWidth, ScaleY(85));
end;

function PageText(Page: TWinControl; Top, Height, FontSize: Integer;
  Text: String; Bold: Boolean): TNewStaticText;
begin
  Result := TNewStaticText.Create(WizardForm);
  Result.Parent := Page;
  Result.Anchors := [akLeft, akTop, akRight];
  Result.AutoSize := False;
  Result.WordWrap := True;
  Result.ShowAccelChar := False;
  Result.Font.Name := 'Microsoft YaHei UI';
  Result.Font.Size := FontSize;
  if Bold then Result.Font.Style := [fsBold];
  Result.Caption := Text;
  Result.SetBounds(0, ScaleY(Top), Page.ClientWidth, ScaleY(Height));
end;

procedure PageDivider(Page: TWinControl; Top: Integer);
var
  Rule: TBevel;
begin
  Rule := TBevel.Create(WizardForm);
  Rule.Parent := Page;
  Rule.Shape := bsTopLine;
  Rule.Anchors := [akLeft, akTop, akRight];
  Rule.SetBounds(0, ScaleY(Top), Page.ClientWidth, ScaleY(2));
end;

procedure LayoutDirectoryPage;
var
  Page: TWinControl;
  ButtonWidth: Integer;
begin
  Page := WizardForm.DirEdit.Parent;
  ButtonWidth := ScaleX(92);
  WizardForm.SelectDirBitmapImage.Visible := False;
  WizardForm.SelectDirLabel.Visible := False;
  WizardForm.SelectDirBrowseLabel.Visible := False;
  WizardForm.DiskSpaceLabel.Visible := False;
  PageText(Page, 3, 23, 11, '安装文件夹', True);
  PageText(Page, 31, 24, 10, '可直接输入路径，也可以浏览选择文件夹。', False);
  WizardForm.DirEdit.Anchors := [akLeft, akTop, akRight];
  WizardForm.DirEdit.SetBounds(0, ScaleY(66), Page.ClientWidth - ButtonWidth - ScaleX(10), ScaleY(27));
  WizardForm.DirBrowseButton.Anchors := [akTop, akRight];
  WizardForm.DirBrowseButton.SetBounds(Page.ClientWidth - ButtonWidth, ScaleY(63), ButtonWidth, ScaleY(29));
  PageDivider(Page, 119);
  PageText(Page, 137, 24, 11, '磁盘空间', True);
  PageText(Page, 163, 45, 10, '全新安装后，应用和打标组件约占 {#InstalledGiB} GiB。联网下载还会占用系统临时目录中的空间。', False);
  PageText(Page, 228, 24, 11, '已有图库', True);
  PageText(Page, 254, 39, 10, '升级时，沿用原安装目录即可继续使用现有图库。', False);
end;

procedure ChangeInstallLocation(Sender: TObject);
begin
  WizardForm.BackButton.OnClick(WizardForm.BackButton);
  WizardForm.ActiveControl := WizardForm.DirEdit;
end;

procedure AddComponentRow(Page: TWinControl; Top: Integer; Name, Detail, Size: String);
var
  Title, Amount: TNewStaticText;
begin
  Title := PageText(Page, Top, 21, 10, Name, True);
  Title.Width := Page.ClientWidth - ScaleX(108);
  Amount := PageText(Page, Top, 21, 10, Size, False);
  Amount.SetBounds(Page.ClientWidth - ScaleX(100), ScaleY(Top), ScaleX(100), ScaleY(21));
  Amount.Anchors := [akTop, akRight];
  Amount.Alignment := taRightJustify;
  PageText(Page, Top + 22, 24, 9, Detail, False);
end;

procedure LayoutReviewPage;
var
  Page: TWinControl;
  ChangeButton: TNewButton;
  ButtonWidth: Integer;
  LocationLabel: TNewStaticText;
begin
  Page := WizardForm.ReadyMemo.Parent;
  WizardForm.ReadyMemo.TabStop := False;
  WizardForm.ReadyMemo.SetBounds(0, 0, 0, 0);
  WizardForm.ReadyLabel.SetBounds(0, 0, 0, 0);
  LocationLabel := PageText(Page, 3, 23, 11, '安装位置', True);
  ButtonWidth := ScaleX(92);
  ReadyPath := TNewEdit.Create(WizardForm);
  ReadyPath.Parent := Page;
  ReadyPath.ReadOnly := True;
  ReadyPath.TabStop := False;
  ReadyPath.Anchors := [akLeft, akTop, akRight];
  ReadyPath.SetBounds(0, ScaleY(33), Page.ClientWidth - ButtonWidth - ScaleX(10), ScaleY(27));
  LocationLabel.FocusControl := ReadyPath;
  ChangeButton := TNewButton.Create(WizardForm);
  ChangeButton.Parent := Page;
  ChangeButton.Caption := '更改位置(&R)';
  ChangeButton.Anchors := [akTop, akRight];
  ChangeButton.SetBounds(Page.ClientWidth - ButtonWidth, ScaleY(30), ButtonWidth, ScaleY(29));
  ChangeButton.OnClick := @ChangeInstallLocation;
  PageDivider(Page, 79);
  PageText(Page, 93, 23, 11, '应用和组件', True);
  AddComponentRow(Page, 119, 'imTage Windows 应用', '浏览、整理图库与管理图片标签。', '已包含');
  AddComponentRow(Page, 165, 'CL Tagger v2 模型', '由 cella110n 提供，同意模型许可后在本机解包。', '{#ModelDisplay}');
  AddComponentRow(Page, 211, 'DirectML 运行库', '适用于支持 Direct3D 12 的 AMD 和 NVIDIA 显卡，运行时自动选卡。', '{#DirectMLDisplay}');
  PageDivider(Page, 263);
  PageText(Page, 277, 22, 11, '安装后约占用 {#InstalledGiB} GiB', True);
  PageText(Page, 303, 34, 9, '模型和 DirectML 均已随附。升级时会复用校验通过的模型。', False);
end;

procedure InitializeWizard;
begin
  LayoutIntro(WizardForm.WizardBitmapImage, WizardForm.WelcomeLabel1, WizardForm.WelcomeLabel2);
  WizardForm.WelcomeLabel2.Caption :=
    '浏览和整理图库，在本机为图片生成标签。' + #13#10 + #13#10 +
    '同意模型许可后，选择安装位置。' + #13#10 +
    '安装器将解包并校验随附的模型和 DirectML 运行库。';
  LayoutIntro(WizardForm.WizardBitmapImage2, WizardForm.FinishedHeadingLabel, WizardForm.FinishedLabel);
  WizardForm.RunList.Left := WizardForm.FinishedLabel.Left;
  WizardForm.RunList.Top := ScaleY(260);
  WizardForm.RunList.Width := WizardForm.FinishedLabel.Width;
  WizardForm.PageNameLabel.Left := WizardForm.PageDescriptionLabel.Left;
  WizardForm.PageNameLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageNameLabel.Font.Size := 13;
  WizardForm.PageNameLabel.Top := ScaleY(7);
  WizardForm.PageDescriptionLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageDescriptionLabel.Top := ScaleY(32);
  LayoutDirectoryPage;
  LayoutReviewPage;
end;

function WebViewInstalled(Root: Integer): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(Root, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', Version)
    and (Version <> '') and (Version <> '0.0.0.0');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Status: Integer;
begin
  Result := '';
  if not ModelLicenseAccepted then begin
    Result := '必须先明确同意 CL Tagger v2 模型许可。';
    Exit;
  end;
  if WebViewInstalled(HKLM32) or WebViewInstalled(HKCU) then Exit;
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install', '',
      SW_HIDE, ewWaitUntilTerminated, Status) or (Status <> 0) or
      not (WebViewInstalled(HKLM32) or WebViewInstalled(HKCU)) then
    Result := '安装 Microsoft Edge WebView2 运行时失败。请检查网络后重试。错误码 ' + IntToStr(Status);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Dir, Params: String;
  Code, I: Integer;
  Output: TExecOutput;
begin
  if CurStep <> ssPostInstall then Exit;
  Dir := ExpandConstant('{app}');
  Params := '--check-backend --backend directml-auto --runtime-dir "' + Dir + '\runtime-directml" --model-root "' + Dir + '\models\cl" --profile-prefix "' + ExpandConstant('{tmp}\imtage-gpu-check') + '"';
  WizardForm.StatusLabel.Caption := '正在验证模型和 DirectML 推理…';
  ProbeError := '显卡验证未通过。请检查 Direct3D 12 显卡驱动。详细信息已写入安装日志。';
  if ExecAndCaptureOutput(Dir + '\imtage-worker.exe', Params, Dir, SW_HIDE, ewWaitUntilTerminated, Code, Output) then begin
    for I := 0 to GetArrayLength(Output.StdErr) - 1 do Log(Output.StdErr[I]);
    if Code = 0 then ProbeError := '';
  end else
    Log('Unable to start the DirectML check. Error code ' + IntToStr(Code));
  if ProbeError = '' then Log('Model integrity and DirectML inference verified.')
  else Log(ProbeError);
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpReady then begin
    WizardForm.ReadyMemo.Visible := False;
    WizardForm.ReadyLabel.Visible := False;
    ReadyPath.Text := WizardDirValue;
  end;
  if CurPageID = wpFinished then begin
    if ProbeError = '' then
      WizardForm.FinishedLabel.Caption := '模型完整性和显卡推理检查均已通过。你可以打开 imTage，导入需要整理的图片文件夹。'
    else begin
      WizardForm.FinishedHeadingLabel.Caption := 'imTage 已安装';
      WizardForm.FinishedLabel.Caption := ProbeError;
    end;
  end;
end;

function CanOpenApp: Boolean;
begin
  Result := ProbeError = '';
end;

function GetCustomSetupExitCode: Integer;
begin
  if ProbeError = '' then Result := 0 else Result := 10;
end;
