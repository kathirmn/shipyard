import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Windows OS-owned process containment (audit v7 case 10). When the process table cannot be read (CIM denied, wmic absent),
 * descendants cannot be enumerated, so ownership is delegated to the OS: the command runs inside a Windows JOB OBJECT created
 * with KILL_ON_JOB_CLOSE. Every descendant (detached ones included: Node/libuv never asks to break away) belongs to the job.
 * When the root exits, the host reports how many processes were still alive in the job, terminates the job, waits until it has
 * zero active processes and prints one `PSC_JOB {...}` line on stderr. If the host itself is killed (deadline, abort), the OS
 * closes the job handle and kills every member. No process-table query is involved at any point.
 */
const CSHARP = String.raw`
using System; using System.Text; using System.Threading; using System.ComponentModel; using System.Runtime.InteropServices;
public static class PscJobHost {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime; public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT_LIMIT i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, out ACCOUNTING i, int l, IntPtr r);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr p, uint c);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint m, uint f);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;
    var sb = new StringBuilder("\""); int bs = 0;
    foreach (char ch in a) {
      if (ch == '\\') { bs++; continue; }
      if (ch == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); } else { sb.Append('\\', bs); sb.Append(ch); }
      bs = 0;
    }
    sb.Append('\\', bs * 2); sb.Append('"'); return sb.ToString();
  }
  static ACCOUNTING Acct(IntPtr job) { ACCOUNTING a; QueryInformationJobObject(job, 1, out a, Marshal.SizeOf(typeof(ACCOUNTING)), IntPtr.Zero); return a; }
  public static int Run(string[] argv, string[] envPairs) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var lim = new EXT_LIMIT(); lim.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no breakaway allowed)
    if (!SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(typeof(EXT_LIMIT)))) throw new Win32Exception();
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
    foreach (var h in new IntPtr[] { si.hStdInput, si.hStdOutput, si.hStdError }) if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1);
    var parts = new string[argv.Length]; for (int i = 0; i < argv.Length; i++) parts[i] = Quote(argv[i]);
    PROCESS_INFORMATION pi;
    // the command gets exactly the minimal environment it was given (the host itself runs with a normal one)
    var envBlock = new StringBuilder(); foreach (var kv in envPairs) { envBlock.Append(kv); envBlock.Append('\0'); } envBlock.Append('\0');
    IntPtr env = Marshal.StringToHGlobalUni(envBlock.ToString());
    // CREATE_SUSPENDED: the root joins the job before it can run (and before any child can escape); 0x400 = unicode environment
    if (!CreateProcess(null, new StringBuilder(string.Join(" ", parts)), IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400 | 0x08000000, env, null, ref si, out pi)) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, pi.hProcess)) { int e = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1); throw new Win32Exception(e); }
    ResumeThread(pi.hThread); CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code; GetExitCodeProcess(pi.hProcess, out code);
    var at = Acct(job);
    uint orphans = at.ActiveProcesses, total = at.TotalProcesses;
    TerminateJobObject(job, 1);
    var after = Acct(job);
    for (int i = 0; i < 400 && after.ActiveProcesses > 0; i++) { Thread.Sleep(25); after = Acct(job); }
    Console.Error.WriteLine("PSC_JOB {\"total\":" + total + ",\"orphans\":" + orphans + ",\"active\":" + after.ActiveProcesses + "}");
    Console.Error.Flush();
    return (int)code;
  }
}`;

export interface JobReport { total: number; orphans: number; active: number }

const HOST_PS1 = [
  "param([string]$ArgvB64, [string]$EnvB64)",
  "$ErrorActionPreference = 'Stop'",
  "try {",
  `  Add-Type -TypeDefinition @'\n${CSHARP}\n'@`,
  "  $dec = { param($b) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) }",
  "  $a = [string[]](ConvertFrom-Json (& $dec $ArgvB64))",
  "  $e = [string[]](ConvertFrom-Json (& $dec $EnvB64))",
  "  $code = [PscJobHost]::Run($a, $e)",
  "} catch {",
  "  [Console]::Error.WriteLine('PSC_JOB_ERROR ' + ($_.Exception.ToString() -replace '\\r?\\n', ' | '))",
  "  exit 97",
  "}",
  "exit $code",
].join("\r\n");

let hostFile: string | null = null;
/** The host script is our own code (no secrets): written once per content hash to the temp directory, then run with -File. */
function hostScript(): string {
  if (hostFile && existsSync(hostFile)) return hostFile;
  const dir = join(tmpdir(), `psc-jobhost-${createHash("sha256").update(HOST_PS1).digest("hex").slice(0, 12)}`);
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "host.ps1");
  if (!existsSync(f)) { const t = `${f}.${process.pid}.tmp`; writeFileSync(t, HOST_PS1, "utf8"); try { renameSync(t, f); } catch { /* a concurrent writer won */ } }
  hostFile = f;
  return f;
}

/**
 * argv for running `argv` inside a kill-on-close Windows job (Windows PowerShell hosts the Win32 job; no shell). `childEnv` is
 * the exact environment the command receives; the host itself should be spawned with the normal process environment.
 */
export function jobHostArgv(argv: string[], childEnv: Record<string, string>, env: NodeJS.ProcessEnv = process.env, script = "host.ps1"): string[] {
  const root = env["SystemRoot"] ?? env["SYSTEMROOT"] ?? "C:\\Windows";
  const ps = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
  return [ps, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, b64(argv), b64(Object.entries(childEnv).map(([k, v]) => `${k}=${v}`))];
}
/** Same as jobHostArgv, with the host script materialized on disk. */
export function jobHostCommand(argv: string[], childEnv: Record<string, string>): string[] {
  return jobHostArgv(argv, childEnv, process.env, hostScript());
}

/** Extract (and remove) the host's report line from stderr. */
export function takeJobReport(stderr: Buffer): { report: JobReport | null; stderr: Buffer; error?: string } {
  const text = stderr.toString("utf8");
  const err = /^PSC_JOB_ERROR (.*)$/m.exec(text);
  if (err) return { report: null, stderr, error: err[1]!.trim() };
  const m = /^PSC_JOB (\{[^\n]*\})\r?$/m.exec(text);
  if (!m) return { report: null, stderr };
  let report: JobReport | null = null;
  try { report = JSON.parse(m[1]!) as JobReport; } catch { report = null; }
  return { report, stderr: Buffer.from(text.replace(m[0], "").replace(/\r?\n\r?\n$/, "\n"), "utf8") };
}
