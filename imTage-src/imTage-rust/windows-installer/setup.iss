#include BuildManifest
#define WindowsAppId "imTage.Windows.x64"
#ifdef IsolatedSmoke
#define DesktopShortcut "{app}\qa-shortcuts\Desktop\imTage"
#define StartMenuShortcut "{app}\qa-shortcuts\Start Menu\imTage"
#else
#define DesktopShortcut "{userdesktop}\imTage"
#define StartMenuShortcut "{userprograms}\imTage\imTage"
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
UsePreviousTasks=yes
DisableWelcomePage=no
DisableDirPage=no
AppendDefaultDirName=no
AllowNoIcons=yes
Compression=lzma2/fast
#ifndef NoModel
LicenseFile={#BuildDir}\model-license.rtf
ArchiveExtraction=full
ExtraDiskSpaceRequired={#ModelPayloadBytes}
#endif
RestartApplications=no
SetupLogging=yes
#ifdef IsolatedSmoke
Uninstallable=no
UsePreviousAppDir=no
#endif

[Languages]
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
#ifdef NoModel
zh.WelcomeLabel1=安装或更新 imTage
#else
zh.WelcomeLabel1=安装 imTage 完整版
#endif
zh.WizardLicense=模型许可
zh.LicenseLabel=CL Tagger v2 的作者 cella110n 提供了以下许可。
zh.LicenseLabel3=请阅读中文参考译文及英文版，并确认是否同意。
zh.WizardSelectDir=安装位置
zh.SelectDirDesc=选择保存应用和打标组件的文件夹。
zh.ButtonWizardBrowse=浏览(&R)…
zh.WizardSelectTasks=快捷方式
zh.SelectTasksDesc=选择要在哪些位置创建 imTage 快捷方式。
zh.SelectTasksLabel2=可以选择一项、两项，或全部取消勾选。
zh.WizardReady=确认安装
zh.ReadyLabel1=请确认安装位置和随附组件。
zh.ButtonInstall=开始安装(&I)
zh.WizardInstalling=正在安装 imTage
#ifdef NoModel
zh.InstallingLabel=正在更新应用和运行库，保留原有模型和图库。
#else
zh.InstallingLabel=安装器正在准备应用、模型和运行库。
#endif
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
#ifdef NoModel
Source: "{#BuildDir}\model-license.rtf"; Flags: dontcopy
#else
Source: "{#BuildDir}\model-payload.zip"; DestDir: "{tmp}"; Flags: nocompression deleteafterinstall; Check: NeedsModel
Source: "{tmp}\model-payload.zip"; DestDir: "{app}\models\cl"; ExtractArchivePassword: "{code:ModelPassword}"; ExternalSize: {#ModelArchiveSize}; Flags: external extractarchive ignoreversion; Check: NeedsModel
#endif
Source: "{#BuildDir}\tag-backend.txt"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: RecordModelConsent

[UninstallDelete]
Type: files; Name: "{app}\licenses\model-consent.txt"

[Tasks]
Name: "desktopicon"; Description: "在桌面创建快捷方式"; Flags: unchecked
Name: "startmenuicon"; Description: "在开始菜单创建快捷方式"

[Icons]
Name: "{#DesktopShortcut}"; Filename: "{app}\imtage.exe"; WorkingDir: "{app}"; IconFilename: "{app}\imTage.ico"; AppUserModelID: "{#WindowsAppId}"; Tasks: desktopicon
Name: "{#StartMenuShortcut}"; Filename: "{app}\imtage.exe"; WorkingDir: "{app}"; IconFilename: "{app}\imTage.ico"; AppUserModelID: "{#WindowsAppId}"; Tasks: startmenuicon

[Run]
Filename: "{app}\imtage.exe"; Description: "打开 imTage"; Flags: postinstall nowait skipifsilent; Check: CanOpenApp

[Code]
var
  ProbeError: String;
  ReadyPath: TNewEdit;
#ifdef NoModel
  ConsentPage: TWizardPage;
  ConsentCheck: TNewCheckBox;
  ModelVerified, HasReceipt, ModelEnabled, ModelFound: Boolean;
  CheckedDir: String;
  ReviewNote: TNewStaticText;
#else
  CheckedModelDir: String;
  FetchModel: Boolean;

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
#endif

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

#ifdef NoModel
function ConsentRecorded(Dir: String): Boolean;
var
  Receipt: AnsiString;
begin
  Result := LoadStringFromFile(Dir + 'licenses\model-consent.txt', Receipt) and
    (Trim(String(Receipt)) = '{#LicenseHash}');
end;

procedure InspectExistingModel;
var
  Dir, ModelDir, Description: String;
begin
  Dir := AddBackslash(WizardDirValue);
  if Dir = CheckedDir then Exit;
  CheckedDir := Dir;
  ConsentCheck.Checked := False;
  ModelDir := Dir + 'models\cl\';
  ModelFound := FileExists(ModelDir + 'model.onnx') or
    FileExists(ModelDir + 'model.onnx.data') or FileExists(ModelDir + 'model_vocabulary.json');
  ModelVerified := False;
  HasReceipt := False;
  Description := WizardForm.PageDescriptionLabel.Caption;
  if ModelFound and not WizardSilent then begin
    WizardForm.PageDescriptionLabel.Caption := '正在校验已有模型，文件约 2 GiB，请稍候…';
    WizardForm.PageDescriptionLabel.Update;
  end;
  try
    if ModelFound then begin
      try
        ModelVerified := ModelMatches(ModelDir);
        if ModelVerified then HasReceipt := ConsentRecorded(Dir);
      except
        Log('Existing model inspection: ' + GetExceptionMessage);
      end;
    end;
  finally
    WizardForm.PageDescriptionLabel.Caption := Description;
  end;
  if not ModelFound then Log('No model installed. No model will be downloaded.')
  else if not ModelVerified then Log('Existing model failed verification. Preserving files.')
  else if HasReceipt then Log('Reusing SHA-256 verified installed model and consent.')
  else Log('Verified model requires optional consent.');
end;

function OptionalConsentGiven: Boolean;
begin
  if WizardSilent then Result := ExpandConstant('{param:ACCEPTMODELLICENSE|0}') = '1'
  else Result := ConsentCheck.Checked;
end;

function ModelSummary: String;
begin
  if not ModelFound then Result := '未安装模型。如需自动打标，请将完整版安装到同一目录。'
  else if not ModelVerified then Result := '模型校验未通过。文件已保留，请用完整版修复后再打标。'
  else if HasReceipt then Result := '已校验本机模型和许可记录，将沿用现有模型。'
  else if OptionalConsentGiven then Result := '你已同意许可，将启用本机模型。'
  else Result := '保留模型，暂不启用打标。可重新运行本安装包同意许可。';
end;

procedure CreateConsentPage;
var
  Viewer: TRichEditViewer;
  LicenseText: AnsiString;
begin
  ConsentPage := CreateCustomPage(wpSelectDir, '启用已有模型（可选）',
    '已校验 CL Tagger v2.00。请阅读许可，或保持未勾选并继续安装。');
  Viewer := TRichEditViewer.Create(ConsentPage);
  Viewer.Parent := ConsentPage.Surface;
  Viewer.SetBounds(0, 0, ConsentPage.SurfaceWidth, ConsentPage.SurfaceHeight - ScaleY(50));
  Viewer.Anchors := [akLeft, akTop, akRight, akBottom];
  Viewer.ReadOnly := True;
  Viewer.ScrollBars := ssVertical;
  Viewer.UseRichEdit := True;
  ExtractTemporaryFile('model-license.rtf');
  if not LoadStringFromFile(ExpandConstant('{tmp}\model-license.rtf'), LicenseText) then
    RaiseException('无法读取 CL Tagger v2 模型许可。');
  Viewer.RTFText := LicenseText;
  ConsentCheck := TNewCheckBox.Create(ConsentPage);
  ConsentCheck.Parent := ConsentPage.Surface;
  ConsentCheck.SetBounds(0, ConsentPage.SurfaceHeight - ScaleY(39), ConsentPage.SurfaceWidth, ScaleY(30));
  ConsentCheck.Anchors := [akLeft, akRight, akBottom];
  ConsentCheck.Caption := '我已阅读并同意上述模型许可，启用本机 AI 打标';
  ConsentCheck.Checked := False;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID <> ConsentPage.ID then Exit;
  InspectExistingModel;
  Result := WizardSilent or not ModelVerified or HasReceipt;
  if not Result then Log('Displaying the optional model license page.');
end;
#else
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

#endif

procedure RecordModelConsent;
begin
#ifdef NoModel
  ModelEnabled := ModelVerified and (HasReceipt or OptionalConsentGiven);
  if not ModelEnabled then begin
    Log('Automatic tagging not enabled. Skipping inference check.');
    Exit;
  end;
  if HasReceipt then Exit;
#else
  if not ModelLicenseAccepted then
    RaiseException('必须先明确同意 CL Tagger v2 模型许可。');
  if FetchModel and not ModelMatches(ExpandConstant('{app}\models\cl\')) then
    RaiseException('随附的 CL Tagger v2 模型 SHA-256 校验失败。');
#endif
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

function InstallLocation(Value: String): String;
var
  Dir: String;
begin
  Dir := RemoveBackslashUnlessRoot(Trim(Value));
  Result := Dir;
  if (Dir = '') or (CompareText(ExtractFileName(Dir), 'imTage') = 0) then Exit;
  { Preserve existing installations made under a custom name by earlier versions. }
  if FileExists(AddBackslash(Dir) + 'imtage.exe') and
     FileExists(AddBackslash(Dir) + 'imtage-host.exe') then Exit;
  Result := AddBackslash(Dir) + 'imTage';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = wpSelectDir then
    WizardForm.DirEdit.Text := InstallLocation(WizardForm.DirEdit.Text);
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
  PageText(Page, 31, 28, 10, '将自动添加 imTage 子文件夹。已选 imTage 或原安装目录时直接使用。', False);
  WizardForm.DirEdit.Anchors := [akLeft, akTop, akRight];
  WizardForm.DirEdit.SetBounds(0, ScaleY(66), Page.ClientWidth - ButtonWidth - ScaleX(10), ScaleY(27));
  WizardForm.DirBrowseButton.Anchors := [akTop, akRight];
  WizardForm.DirBrowseButton.SetBounds(Page.ClientWidth - ButtonWidth, ScaleY(63), ButtonWidth, ScaleY(29));
  PageDivider(Page, 119);
  PageText(Page, 137, 24, 11, '磁盘空间', True);
#ifdef NoModel
  PageText(Page, 163, 45, 10, '程序和运行库约占 {#InstalledSize}。本包不会下载或替换模型。', False);
#else
  PageText(Page, 163, 45, 10, '全新安装约占 {#InstalledSize}。解包模型还需要约 2 GiB 临时空间。', False);
#endif
  PageText(Page, 228, 24, 11, '已有图库', True);
  PageText(Page, 254, 39, 10, '升级时，沿用原安装目录即可继续使用现有图库。', False);
end;

procedure ChangeInstallLocation(Sender: TObject);
begin
  WizardForm.BackButton.OnClick(WizardForm.BackButton);
  if WizardForm.CurPageID = wpSelectTasks then
    WizardForm.BackButton.OnClick(WizardForm.BackButton);
#ifdef NoModel
  if WizardForm.CurPageID = ConsentPage.ID then
    WizardForm.BackButton.OnClick(WizardForm.BackButton);
#endif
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
#ifdef NoModel
  AddComponentRow(Page, 165, 'CL Tagger v2 模型', '不下载、不替换模型。未启用模型时仍可浏览和手动整理。', '未随附');
#else
  AddComponentRow(Page, 165, 'CL Tagger v2 模型', '由 cella110n 提供，同意模型许可后在本机解包。', '{#ModelDisplay}');
#endif
  AddComponentRow(Page, 211, 'DirectML 运行库', '适用于支持 Direct3D 12 的 AMD 和 NVIDIA 显卡，运行时自动选卡。', '{#DirectMLDisplay}');
  PageDivider(Page, 263);
#ifdef NoModel
  PageText(Page, 277, 22, 11, '程序和运行库约占 {#InstalledSize}', True);
  ReviewNote := PageText(Page, 303, 34, 9, '', False);
#else
  PageText(Page, 277, 22, 11, '安装后约占用 {#InstalledSize}', True);
  PageText(Page, 303, 34, 9, '模型和 DirectML 均已随附。升级时会复用校验通过的模型。', False);
#endif
end;

procedure InitializeWizard;
begin
  LayoutIntro(WizardForm.WizardBitmapImage, WizardForm.WelcomeLabel1, WizardForm.WelcomeLabel2);
#ifdef NoModel
  CreateConsentPage;
  WizardForm.WelcomeLabel2.Caption :=
    '程序包内含 imTage 和 DirectML，不含打标模型。' + #13#10 + #13#10 +
    '更新时请选择原安装目录，保留已有模型和图库。' + #13#10 +
    '没有模型也可浏览、收藏和手动整理图片。';
#else
  WizardForm.WelcomeLabel2.Caption :=
    '浏览和整理图库，在本机为图片生成标签。' + #13#10 + #13#10 +
    '同意模型许可后，选择安装位置。' + #13#10 +
    '安装器将解包并校验随附的模型和 DirectML 运行库。';
#endif
  LayoutIntro(WizardForm.WizardBitmapImage2, WizardForm.FinishedHeadingLabel, WizardForm.FinishedLabel);
  WizardForm.RunList.Left := WizardForm.FinishedLabel.Left;
  WizardForm.RunList.Top := ScaleY(260);
  WizardForm.RunList.Width := WizardForm.FinishedLabel.Width;
  WizardForm.PageNameLabel.AutoSize := False;
  WizardForm.PageNameLabel.WordWrap := False;
  WizardForm.PageNameLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageNameLabel.Font.Size := 13;
  WizardForm.PageNameLabel.SetBounds(WizardForm.PageDescriptionLabel.Left,
    ScaleY(2), WizardForm.PageDescriptionLabel.Width, ScaleY(29));
  WizardForm.PageDescriptionLabel.AutoSize := False;
  WizardForm.PageDescriptionLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageDescriptionLabel.Top := ScaleY(31);
  WizardForm.PageDescriptionLabel.Height := ScaleY(28);
  WizardForm.DirEdit.Text := InstallLocation(WizardForm.DirEdit.Text);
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
#ifdef NoModel
  InspectExistingModel;
#else
  if not ModelLicenseAccepted then begin
    Result := '必须先明确同意 CL Tagger v2 模型许可。';
    Exit;
  end;
#endif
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
#ifdef NoModel
  if not ModelEnabled then Exit;
#endif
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
#ifdef NoModel
    InspectExistingModel;
    ReviewNote.Caption := ModelSummary;
#endif
  end;
  if CurPageID = wpFinished then begin
#ifdef NoModel
    if not ModelEnabled then begin
      WizardForm.FinishedLabel.Caption := ModelSummary + #13#10 + #13#10 +
        '现在可以打开 imTage，浏览和整理图库。';
      Exit;
    end;
#endif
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
