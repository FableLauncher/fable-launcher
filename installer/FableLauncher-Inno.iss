; Copyright 2026 Wisp Studios
; SPDX-License-Identifier: Apache-2.0

#define AppName "Fable Launcher"
#define AppIdentifier "com.fablelauncher.app"
#define ManualAppId "com.fablelauncher.app-manual"
#define AppPublisher "Wisp Studios"
#define AppExeName "fable-launcher.exe"
#define AppBinaryDir GetEnv("FABLE_INNO_APP_DIR")

#if AppBinaryDir == ""
  #error FABLE_INNO_APP_DIR must point to the Inno launcher binaries
#endif

[Setup]
AppId={#ManualAppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion} {#AppBuildType}
AppPublisher={#AppPublisher}
Compression=zip
SolidCompression=no
DefaultDirName={localappdata}\Fable Launcher Manual
DisableProgramGroupPage=yes
DisableWelcomePage=yes
DisableDirPage=yes
DisableReadyPage=yes
DisableFinishedPage=yes
DisableStartupPrompt=yes
PrivilegesRequired=lowest
OutputBaseFilename={#AppInstallerBaseFilename}
UsePreviousAppDir=no
OutputDir=..\release\{#AppVersion} {#AppBuildType}
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\resources\icon.ico
Uninstallable=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ChangesAssociations=no
CloseApplications=no
RestartApplications=no
AppMutex=FableLauncherManual

[Files]
Source: "{#AppBinaryDir}\fable-launcher.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#AppBinaryDir}\fable-launcher-updater.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#AppBinaryDir}\resources\icon.ico"; DestDir: "{app}\resources"; Flags: ignoreversion
Source: "..\src-tauri\icons\128x128.png"; DestName: "fable-installer-logo.png"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\icon.ico"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\icon.ico"

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Launch Fable Launcher"; Flags: nowait postinstall skipifsilent

[Code]
const
  BM_CLICK = $00F5;

var
  CustomLogo: TBitmapImage;
  CustomStatusLabel: TNewStaticText;
  CustomProgressGauge: TNewProgressBar;
  AutoStartPending: Boolean;

procedure WizardFormActivate(Sender: TObject);
begin
  { The wizard's page state is not ready while InitializeWizard is running.
    Defer the transition until the form has entered the message loop. This
    avoids asking Inno to navigate from an uninitialized page (page ID 0). }
  WizardForm.NextButton.Visible := False;
  WizardForm.BackButton.Visible := False;
  WizardForm.CancelButton.Visible := False;
  WizardForm.InnerNotebook.Visible := False;
  WizardForm.OuterNotebook.Visible := False;
  if AutoStartPending then
  begin
    AutoStartPending := False;
    PostMessage(WizardForm.NextButton.Handle, BM_CLICK, 0, 0);
  end;
end;

procedure InitializeWizard;
begin
  WizardForm.Caption := 'Fable Launcher Setup';
  WizardForm.Width := ScaleX(475);
  WizardForm.Height := ScaleY(190);
  WizardForm.Color := $00333333;
  WizardForm.Font.Color := clWhite;
  WizardForm.BorderStyle := bsSingle;
  WizardForm.Position := poScreenCenter;
  WizardForm.NextButton.Visible := False;
  WizardForm.BackButton.Visible := False;
  WizardForm.CancelButton.Visible := False;
  WizardForm.Bevel.Visible := False;
  WizardForm.WizardBitmapImage.Visible := False;
  WizardForm.WizardBitmapImage2.Visible := False;
  WizardForm.WizardSmallBitmapImage.Visible := False;
  WizardForm.OnActivate := @WizardFormActivate;
  AutoStartPending := CompareText(ParamStr(1), '/PREVIEW') <> 0;
  ExtractTemporaryFile('fable-installer-logo.png');
  CustomLogo := TBitmapImage.Create(WizardForm);
  CustomLogo.PngImage.LoadFromFile(ExpandConstant('{tmp}\fable-installer-logo.png'));
  CustomLogo.Parent := WizardForm;
  CustomLogo.BackColor := clNone;
  CustomLogo.Stretch := True;
  CustomLogo.Left := ScaleX(18);
  CustomLogo.Top := ScaleY(50);
  CustomLogo.Width := ScaleX(42);
  CustomLogo.Height := ScaleY(42);
  WizardForm.StatusLabel.Caption := 'Installing, please wait...';
  WizardForm.StatusLabel.Left := ScaleX(74);
  WizardForm.StatusLabel.Top := ScaleY(57);
  WizardForm.StatusLabel.Font.Size := 10;
  WizardForm.StatusLabel.Font.Style := [fsBold];
  WizardForm.StatusLabel.Font.Color := clWhite;
  CustomStatusLabel := TNewStaticText.Create(WizardForm);
  CustomStatusLabel.Parent := WizardForm;
  CustomStatusLabel.Caption := 'Installing, please wait...';
  CustomStatusLabel.Left := ScaleX(74);
  CustomStatusLabel.Top := ScaleY(57);
  CustomStatusLabel.Font.Size := 10;
  CustomStatusLabel.Font.Style := [fsBold];
  CustomStatusLabel.Font.Color := clWhite;
  CustomProgressGauge := TNewProgressBar.Create(WizardForm);
  CustomProgressGauge.Parent := WizardForm;
  CustomProgressGauge.Left := ScaleX(18);
  CustomProgressGauge.Top := ScaleY(137);
  CustomProgressGauge.Width := ScaleX(439);
  CustomProgressGauge.Height := ScaleY(21);
  CustomProgressGauge.Min := 0;
  CustomProgressGauge.Max := 100;
  CustomProgressGauge.Position := 0;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpInstalling then
  begin
    WizardForm.NextButton.Visible := False;
    WizardForm.BackButton.Visible := False;
    WizardForm.CancelButton.Visible := False;
    WizardForm.StatusLabel.Caption := 'Installing, please wait...';
    CustomStatusLabel.Caption := 'Installing, please wait...';
  end;
end;

procedure CurInstallProgressChanged(CurProgress, MaxProgress: Integer);
begin
  if Assigned(CustomProgressGauge) then
  begin
    CustomProgressGauge.Max := MaxProgress;
    CustomProgressGauge.Position := CurProgress;
  end;
end;

function InstallLocationMatches(const UninstallKey, TargetDirectory: String): Boolean;
var
  InstallLocation: String;
begin
  Result :=
    RegQueryStringValue(
      HKEY_CURRENT_USER,
      'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + UninstallKey,
      'InstallLocation',
      InstallLocation
    ) and
    (CompareText(RemoveBackslash(InstallLocation), RemoveBackslash(TargetDirectory)) = 0);
end;

function ConflictingInstallationAtDefaultDirectory(): Boolean;
var
  ManualDirectory: String;
  ExistingManualDirectory: String;
begin
  ManualDirectory := ExpandConstant('{localappdata}\Fable Launcher Manual');
  if RegKeyExists(
    HKEY_CURRENT_USER,
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ManualAppId}_is1'
  ) then
  begin
    if not RegQueryStringValue(
      HKEY_CURRENT_USER,
      'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ManualAppId}_is1',
      'InstallLocation',
      ExistingManualDirectory
    ) then
    begin
      Result := True;
      Exit;
    end;
    if CompareText(RemoveBackslash(ExistingManualDirectory), RemoveBackslash(ManualDirectory)) <> 0 then
    begin
      Result := False;
      Exit;
    end;
  end;
  Result :=
    InstallLocationMatches('Fable Launcher', ManualDirectory) or
    InstallLocationMatches('com.fablelauncher.app_is1', ManualDirectory) or
    ((DirExists(ManualDirectory) or FileExists(ManualDirectory + '\fable-launcher.exe')) and
      not InstallLocationMatches('{#ManualAppId}_is1', ManualDirectory));
end;

function ExistingManualInstallationMatchesAppDir(): Boolean;
begin
  Result := InstallLocationMatches('{#ManualAppId}_is1', ExpandConstant('{app}'));
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if ConflictingInstallationAtDefaultDirectory() then
  begin
    MsgBox(
      'A different Fable Launcher installation already occupies the manual installation directory.'#13#10#13#10 +
      'This manual installer will not overwrite or replace that installation. Uninstall it first or choose a different installation directory.',
      mbError,
      MB_OK
    );
    Result := False;
    Exit;
  end;
  { A matching manual installation is updated in place by AppId. Other
    products at the manual directory are rejected above; there is no
    confirmation flow for the supported same-AppId update path. }
end;
