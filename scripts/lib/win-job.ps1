param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("run", "alive", "terminate")]
  [string]$Mode,
  [Parameter(Mandatory = $true)]
  [string]$JobName,
  [string]$Exe = "",
  [string]$ArgsJson = "[]",
  [string]$ArgsFile = "",
  [int]$WaitCommit = 0,
  [string]$Cwd = ""
)

$ErrorActionPreference = "Stop"

$source = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class MyWorkflowWinJob {
    public const int JobObjectBasicAccountingInformation = 1;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    public const uint JOB_OBJECT_QUERY = 0x0004;
    public const uint JOB_OBJECT_TERMINATE = 0x0008;
    public const uint CREATE_SUSPENDED = 0x00000004;
    public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    public const uint CREATE_NO_WINDOW = 0x08000000;
    public const uint STARTF_USESTDHANDLES = 0x00000100;
    public const int STD_INPUT_HANDLE = -10;
    public const int STD_OUTPUT_HANDLE = -11;
    public const int STD_ERROR_HANDLE = -12;
    public const uint INFINITE = 0xFFFFFFFF;
    public const int ERROR_FILE_NOT_FOUND = 2;

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long ThisPeriodTotalUserTime;
        public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount;
        public uint TotalProcesses;
        public uint ActiveProcesses;
        public uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr OpenJobObjectW(uint dwDesiredAccess, bool bInheritHandles, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info,
        uint infoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool QueryInformationJobObject(
        IntPtr hJob,
        int infoClass,
        out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info,
        uint infoLength,
        out uint returnLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped
    );

    public static string QuoteArg(string arg) {
        if (arg == null) return "\"\"";
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\r', '\"' }) < 0) {
            return arg;
        }
        var sb = new StringBuilder();
        sb.Append('\"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++) {
            char c = arg[i];
            if (c == '\\') {
                backslashes++;
            } else if (c == '\"') {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('\"');
                backslashes = 0;
            } else {
                sb.Append('\\', backslashes);
                sb.Append(c);
                backslashes = 0;
            }
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('\"');
        return sb.ToString();
    }

    public static string ReadCommitLine() {
        IntPtr hIn = GetStdHandle(STD_INPUT_HANDLE);
        if (hIn == IntPtr.Zero || hIn == new IntPtr(-1)) return null;
        var ms = new MemoryStream();
        byte[] buf = new byte[1];
        uint read = 0;
        while (ReadFile(hIn, buf, 1, out read, IntPtr.Zero) && read == 1) {
            if (buf[0] == (byte)'\n') break;
            if (buf[0] != (byte)'\r') {
                ms.WriteByte(buf[0]);
                if (ms.Length > 64) break;
            }
        }
        if (ms.Length == 0 && read == 0) return null;
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    public static uint QueryActiveProcesses(IntPtr hJob) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION acct;
        uint retLen;
        if (!QueryInformationJobObject(
            hJob,
            JobObjectBasicAccountingInformation,
            out acct,
            (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)),
            out retLen
        )) {
            int err = Marshal.GetLastWin32Error();
            throw new InvalidOperationException("QueryInformationJobObject failed: " + err);
        }
        return acct.ActiveProcesses;
    }

    public static int QueryAlive(string jobName, out uint active) {
        active = 0;
        IntPtr hJob = OpenJobObjectW(JOB_OBJECT_QUERY, false, jobName);
        if (hJob == IntPtr.Zero) {
            int err = Marshal.GetLastWin32Error();
            if (err == ERROR_FILE_NOT_FOUND) return 0;
            return err;
        }
        try {
            active = QueryActiveProcesses(hJob);
            return 0;
        } finally {
            CloseHandle(hJob);
        }
    }

    public static int TerminateJob(string jobName, out uint active) {
        active = 0;
        IntPtr hJob = OpenJobObjectW(JOB_OBJECT_TERMINATE | JOB_OBJECT_QUERY, false, jobName);
        if (hJob == IntPtr.Zero) {
            int err = Marshal.GetLastWin32Error();
            if (err == ERROR_FILE_NOT_FOUND) return 0;
            return err;
        }
        try {
            if (!TerminateJobObject(hJob, 130)) {
                int err = Marshal.GetLastWin32Error();
                if (err != 0) return err;
            }
            active = QueryActiveProcesses(hJob);
            return 0;
        } finally {
            CloseHandle(hJob);
        }
    }

    public static int RunInJob(string jobName, string exe, string[] args, bool waitCommit, string cwd) {
        IntPtr hJob = CreateJobObjectW(IntPtr.Zero, jobName);
        if (hJob == IntPtr.Zero) {
            throw new InvalidOperationException("CreateJobObjectW failed: " + Marshal.GetLastWin32Error());
        }
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try {
            var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(
                hJob,
                JobObjectExtendedLimitInformation,
                ref ext,
                (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))
            )) {
                throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
            }

            if (waitCommit) {
                string line = ReadCommitLine();
                if (line != "GO") {
                    return 130;
                }
            }

            var cmdLine = new StringBuilder();
            cmdLine.Append(QuoteArg(exe));
            if (args != null) {
                for (int i = 0; i < args.Length; i++) {
                    cmdLine.Append(' ');
                    cmdLine.Append(QuoteArg(args[i]));
                }
            }

            var si = new STARTUPINFO();
            si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

            uint flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
            string workDir = string.IsNullOrEmpty(cwd) ? null : cwd;
            if (!CreateProcessW(
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                flags,
                IntPtr.Zero,
                workDir,
                ref si,
                out pi
            )) {
                throw new InvalidOperationException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
            }

            if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                TerminateJobObject(hJob, 1);
                throw new InvalidOperationException("AssignProcessToJobObject failed: " + err);
            }

            uint prevSuspend = ResumeThread(pi.hThread);
            if (prevSuspend == 0xFFFFFFFF) {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                TerminateJobObject(hJob, 1);
                throw new InvalidOperationException("ResumeThread failed: " + err);
            }

            CloseHandle(pi.hThread);
            pi.hThread = IntPtr.Zero;

            WaitForSingleObject(pi.hProcess, INFINITE);
            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);
            return (int)exitCode;
        } finally {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            CloseHandle(hJob);
        }
    }
}
"@

Add-Type -TypeDefinition $source -Language CSharp

if ($Mode -eq "alive") {
  [uint32]$active = 0
  $err = [MyWorkflowWinJob]::QueryAlive($JobName, [ref]$active)
  if ($err -ne 0) {
    [Console]::Error.WriteLine("OpenJobObjectW/QueryInformationJobObject failed: $err")
    exit 1
  }
  [Console]::Out.WriteLine($active)
  exit 0
}

if ($Mode -eq "terminate") {
  [uint32]$active = 0
  $err = [MyWorkflowWinJob]::TerminateJob($JobName, [ref]$active)
  if ($err -ne 0) {
    [Console]::Error.WriteLine("OpenJobObjectW/TerminateJobObject failed: $err")
    exit 1
  }
  [Console]::Out.WriteLine($active)
  exit 0
}

if ($Mode -eq "run") {
  if ([string]::IsNullOrEmpty($Exe)) {
    [Console]::Error.WriteLine("Missing required -Exe for -Mode run")
    exit 1
  }
  $rawJson = $ArgsJson
  if (-not [string]::IsNullOrEmpty($ArgsFile)) {
    $rawJson = [System.IO.File]::ReadAllText($ArgsFile, [System.Text.Encoding]::UTF8)
    Remove-Item -LiteralPath $ArgsFile -Force -ErrorAction SilentlyContinue
  }
  $parsedArgs = @()
  if (-not [string]::IsNullOrEmpty($rawJson)) {
    $obj = ConvertFrom-Json -InputObject $rawJson
    if ($null -ne $obj) {
      if ($obj -is [System.Array]) {
        $parsedArgs = [string[]]@($obj | ForEach-Object { [string]$_ })
      } else {
        $parsedArgs = [string[]]@([string]$obj)
      }
    }
  }
  $exitCode = [MyWorkflowWinJob]::RunInJob($JobName, $Exe, $parsedArgs, ($WaitCommit -eq 1), $Cwd)
  exit $exitCode
}
