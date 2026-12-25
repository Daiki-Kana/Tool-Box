; ==============================================================================
; WebSlideSwitch Windows インストーラ定義 (Inno Setup 6)
; ==============================================================================

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

#define AppName "WebSlideSwitch"
#define AppPublisher "WebSlideSwitch"
#define AppExeName "WebSlideSwitch.exe"

[Setup]
AppId={{8D6E4A72-3C9B-4F55-9A1E-72B4C8D90E11}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\..\dist-installer
OutputBaseFilename=WebSlideSwitch-Setup-Windows
SetupIconFile=..\assets\app.ico
UninstallDisplayIcon={app}\{#AppExeName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "japanese"; MessagesFile: "compiler:Languages\Japanese.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "autostart"; Description: "Windows ログイン時に自動で起動する"; GroupDescription: "スタートアップ:"

[Files]
; PyInstaller 生成物（Python / PySide6 同梱）
Source: "..\..\dist\WebSlideSwitch\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
; Node.js サーバー & 本番依存 & フロントエンド & Windows 入力スクリプト & cloudflared & 同梱 node.exe
Source: "..\..\build-stage\server\*"; DestDir: "{app}\server"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
; ログイン時自動起動（選択時のみ）
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "{#AppName}"; ValueData: """{app}\{#AppExeName}"""; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
