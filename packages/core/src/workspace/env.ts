/**
 * The minimal environment every spawned tool is allowed to inherit, per OS. Credentials and arbitrary variables are NOT
 * inherited; what a CLI needs to find its own home/config/temp directories is. Windows variable names are case-insensitive,
 * so they are read through process.env (which resolves `Path` vs `PATH`) and written under their canonical spelling.
 */
const COMMON = ["PATH", "LANG", "LC_ALL", "TERM"] as const;
const WINDOWS = ["PATHEXT", "SystemRoot", "SystemDrive", "ComSpec", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "windir"] as const;
const POSIX = ["HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"] as const;

export function baseEnv(extra: Record<string, string> = {}, platform: NodeJS.Platform = process.platform, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [...COMMON, ...(platform === "win32" ? WINDOWS : POSIX)]) {
    const v = source[k];
    if (v) out[k] = v;
  }
  return { ...out, ...extra };
}
