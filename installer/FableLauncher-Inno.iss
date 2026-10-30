#define AppName "Fable Launcher"
#ifndef AppVersion
  #define AppVersion "0.1.10"
#endif
#ifndef AppChannel
  #define AppChannel "beta"
#endif
#define AppIdentifier "com.fablelauncher.app"
#define AppPublisher "Fable Launcher"
#define AppExeName "fable-launcher.exe"

[Setup]
AppId={#AppIdentifier}-manual
AppName={#AppName} Manual Installer
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion} {#AppChannel}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Fable Launcher Manual
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=FableLauncher-{#AppVersion}-windows-x86_64-inno-setup
UsePreviousAppDir=yes
OutputDir=.\Output
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayName={#AppName} Manual Installer
Uninstallable=yes
ArchitecturesInstallIn64BitMode=x64compatible
ChangesAssociations=no
CloseApplications=yes
RestartApplications=no

[Files]
Source: "..\src-tauri\target\release\fable-launcher.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\src-tauri\target\release\fable-launcher-updater.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\src-tauri\target\release\resources\icon.ico"; DestDir: "{app}\resources"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Fable Launcher Manual"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\icon.ico"
Name: "{autodesktop}\Fable Launcher Manual"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\icon.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Launch Fable Launcher"; Flags: nowait postinstall skipifsilent

[Code]
function ExistingInstallationDetected(): Boolean;
begin
  Result :=
    RegKeyExists(HKEY_CURRENT_USER, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\com.fablelauncher.app-manual_is1') or
    RegKeyExists(HKEY_CURRENT_USER, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\com.fablelauncher.app_is1') or
    RegKeyExists(HKEY_CURRENT_USER, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\Fable Launcher') or
    DirExists(ExpandConstant('{localappdata}\Programs\Fable Launcher')) or
    DirExists(ExpandConstant('{localappdata}\Fable Launcher')) or
    DirExists(ExpandConstant('{localappdata}\Fable Launcher Manual'));
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if ExistingInstallationDetected() then
    Result := MsgBox(
      'An existing Fable Launcher installation was detected.'#13#10#13#10 +
      'This manual installer uses a separate folder and will not uninstall or migrate the existing installation. ' +
      'Minecraft instances, worlds, mods, accounts, settings, and other user data are not removed.'#13#10#13#10 +
      'Continue with a separate installation?',
      mbConfirmation,
      MB_YESNO
    ) = IDYES;
end;
