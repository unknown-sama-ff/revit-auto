# Optional per-user skill entrypoints. Keep the canonical instructions in the checkout.
function Test-RevitSkillPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.Substring(2).Contains(':')) { return $false }
    try {
        $full = [IO.Path]::GetFullPath($Path)
        if ([IO.DriveInfo]::new($full.Substring(0,3)).DriveType -ne 'Fixed') { return $false }
        $chain = @()
        for ($part=[IO.DirectoryInfo]::new($full); $part; $part=$part.Parent) { $chain = @($part.FullName) + $chain }
        foreach ($item in $chain) {
            try {
                if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { return $false }
            } catch [IO.FileNotFoundException] { return $true }
              catch [IO.DirectoryNotFoundException] { return $true }
        }
        return $true
    } catch { return $false }
}

function Get-RevitSkillClients {
    $user = $env:USERPROFILE
    if (!$user) { throw 'No Windows user profile.' }
    $codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { [IO.Path]::Combine($user,'.codex') }
    $claude = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { [IO.Path]::Combine($user,'.claude') }
    $cursor = [IO.Path]::Combine($user,'.cursor')
    $shared = [IO.Path]::Combine($user,'.agents','skills')
    foreach ($client in @(
        @{name='Codex'; command='codex'; config=$codex; skills=$shared; alternate=[IO.Path]::Combine($codex,'skills')}
        @{name='ClaudeCode'; command='claude'; config=$claude; skills=[IO.Path]::Combine($claude,'skills')}
        @{name='Cursor'; command='cursor'; config=$cursor; skills=[IO.Path]::Combine($cursor,'skills'); alternate=$shared}
    )) {
        $directory = (Test-RevitSkillPath $client.config) -and [IO.Directory]::Exists($client.config)
        $client.detected = $directory -or [bool](Get-Command $client.command -CommandType Application,ExternalScript -ErrorAction SilentlyContinue)
        $client
    }
}

function Get-RevitSkillEntry([string]$Root) {
    $source = [IO.Path]::Combine($Root,'skills','revit-cad-auto-modeling','SKILL.md')
    if (!(Test-RevitSkillPath $source) -or ![IO.File]::Exists($source)) { throw 'Bundled modeling skill is unavailable.' }
    $link = [Uri]::new([IO.Path]::GetFullPath($source)).AbsoluteUri
    return (@(
        '---'
        'name: revit-cad-auto-modeling'
        'description: Use for CAD, DWG or DXF drawing review and CAD-to-Revit BIM modeling with revit-custom. 看图建模、CAD 转 Revit、图纸预检、建筑及结构自动建模。'
        '---'
        ''
        '# Revit CAD modeling'
        ''
        "Read [the bundled modeling workflow]($link) before acting. Resolve its relative paths from the original file."
        'If the checkout is missing, stop and locate it. This entry grants no write authorization.'
        'Use revit_toolsets, revit_describe_tool and revit_call_tool for hidden tools. Preserve drawing review, approval and verification gates.'
        ''
    ) -join [char]10)
}

function Set-RevitSkillEntry($Client,[string]$Root,[bool]$Install,[bool]$Preview) {
    $dir = [IO.Path]::Combine($Client.skills,'revit-cad-auto-modeling')
    $file = [IO.Path]::Combine($dir,'SKILL.md')
    $result = [ordered]@{client=$Client.name; detected=$Client.detected; path=$file; requested=$Install; status='absent'}
    try {
        $content = Get-RevitSkillEntry $Root
        if (!(Test-RevitSkillPath $file)) { $result.status='unsafe_path'; return $result }
        if ([IO.File]::Exists($file)) {
            $result.status = 'existing_preserved'
            if ([IO.FileInfo]::new($file).Length -lt 16384 -and [IO.File]::ReadAllText($file) -ceq $content) {
                $result.status = 'installed'
            }
            return $result
        }
        if ($Client.alternate) {
            $other = [IO.Path]::Combine($Client.alternate,'revit-cad-auto-modeling','SKILL.md')
            if ((Test-RevitSkillPath $other) -and [IO.File]::Exists($other)) {
                $result.path = $other
                $result.status = 'existing_preserved'
                if ([IO.FileInfo]::new($other).Length -lt 16384 -and [IO.File]::ReadAllText($other) -ceq $content) {
                    $result.status = 'shared_entry'
                }
                return $result
            }
        }
        if (!$Install) { return $result }
        if ($Preview) { $result.status='would_install'; return $result }
        # Never overwrite another copy or follow a junction in the user's skill tree.
        $null = [IO.Directory]::CreateDirectory($dir)
        if (!(Test-RevitSkillPath $file)) { $result.status='unsafe_path'; return $result }
        $temp = [IO.Path]::Combine($dir,'.revit-'+[Guid]::NewGuid().ToString('N')+'.tmp')
        try {
            [IO.File]::WriteAllText($temp,$content,[Text.UTF8Encoding]::new($false))
            [IO.File]::Move($temp,$file)
            $result.status = 'installed'
        } finally {
            if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
        }
    } catch { $result.status='failed' }
    return $result
}
