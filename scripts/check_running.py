"""启动前检查目标端口与旧版 bridge_server.py 进程，展示详情并交互确认是否重启。"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List


def _parse_port(argv: List[str], default: int = 18765) -> int:
    for i, arg in enumerate(argv):
        if arg == "--port" and i + 1 < len(argv):
            try:
                return int(argv[i + 1])
            except ValueError:
                return default
        if arg.startswith("--port="):
            try:
                return int(arg.split("=", 1)[1])
            except ValueError:
                return default
    return default


def _matches_bridge_process(command_line: str, port: int) -> bool:
    args = [quoted or plain for quoted, plain in re.findall(r'"([^"]*)"|(\S+)', command_line)]
    script_args = [arg for arg in args if arg.replace("\\", "/").lower().endswith("/bridge_server.py") or arg.lower() == "bridge_server.py"]
    if not script_args:
        return False
    script_path = (Path(__file__).resolve().parents[1] / "sdk/python/bridge_server.py").as_posix().lower()
    if any(arg.replace("\\", "/").lower() == script_path for arg in script_args):
        return True
    return any(
        arg == f"--port={port}" or (arg == "--port" and i + 1 < len(args) and args[i + 1] == str(port))
        for i, arg in enumerate(args)
    )


def _query_existing_processes(port: int) -> List[Dict[str, Any]]:
    ps_script = f"""
$ErrorActionPreference = 'SilentlyContinue'
$port = {int(port)}
$pids = @{{}}
$conns = Get-NetTCPConnection -LocalPort $port -State Listen
foreach ($c in $conns) {{
  if ($c.OwningProcess -and $c.OwningProcess -gt 0) {{
    $pids[[int]$c.OwningProcess] = "listening:$port"
  }}
}}
$allProcs = Get-CimInstance Win32_Process
foreach ($p in $allProcs) {{
  if ($p.Name -like 'python*' -and $p.CommandLine -and $p.CommandLine -like '*bridge_server.py*') {{
    $pidInt = [int]$p.ProcessId
    if ($pidInt -ne $PID -and -not $pids.ContainsKey($pidInt)) {{
      $pids[$pidInt] = 'bridge_server'
    }}
  }}
}}
$result = @()
foreach ($kv in $pids.GetEnumerator()) {{
  $p = $allProcs | Where-Object {{ [int]$_.ProcessId -eq $kv.Key }} | Select-Object -First 1
  if ($p) {{
    $created = ''
    if ($p.CreationDate) {{
      try {{ $created = $p.CreationDate.ToString('yyyy-MM-dd HH:mm:ss') }} catch {{ $created = [string]$p.CreationDate }}
    }}
    $result += [PSCustomObject]@{{
      pid = [int]$p.ProcessId
      parentPid = [int]$p.ParentProcessId
      name = [string]$p.Name
      reason = [string]$kv.Value
      startedAt = $created
      commandLine = [string]$p.CommandLine
    }}
  }}
}}
if ($result.Count -eq 0) {{ '[]' }} else {{ ConvertTo-Json -InputObject @($result) -Compress }}
"""
    try:
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        text = out.decode("utf-8", errors="replace").strip()
        if not text:
            return []
        data = json.loads(text)
        return [
            item for item in data
            if str(item.get("reason", "")).startswith("listening:")
            or _matches_bridge_process(str(item.get("commandLine", "")), port)
        ] if isinstance(data, list) else []
    except Exception:
        return []


def _kill_pids(pids: List[int]) -> None:
    for pid in pids:
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
        except Exception:
            pass


def main() -> int:
    argv = sys.argv[1:]
    if any(a in ("-h", "--help") for a in argv):
        return 0

    port = _parse_port(argv, default=18765)
    procs = _query_existing_processes(port)
    if not procs:
        return 0

    print("=" * 64)
    print(f" [检测到旧进程] 端口 {port} 或 Browser Bridge 已有实例在运行：")
    print("=" * 64)
    for idx, p in enumerate(procs, 1):
        reason_label = f"占用端口 {port}" if str(p.get("reason", "")).startswith("listening:") else "后台 bridge_server 进程"
        print(f" {idx}. PID      : {p.get('pid')} ({p.get('name') or 'unknown'}) [{reason_label}]")
        print(f"    启动时间 : {p.get('startedAt') or '未知'}")
        print(f"    运行命令 : {p.get('commandLine') or '(无命令行信息)'}")
    print("=" * 64)

    try:
        ans = input(" 是否结束上述旧进程并重新启动服务？[Y/n] (直接回车默认重启): ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print("\n 已取消启动。")
        return 1

    if ans in ("n", "no"):
        print(" 已保留旧进程，取消本次启动。")
        return 1

    pids = [int(p["pid"]) for p in procs if p.get("pid")]
    print(f" 正在结束旧进程 (PID: {', '.join(str(x) for x in pids)})...")
    _kill_pids(pids)

    deadline = time.time() + 5.0
    while time.time() < deadline:
        remaining = _query_existing_processes(port)
        if not remaining:
            print(" 旧进程已全部结束，即将启动新服务...\n")
            return 0
        time.sleep(0.3)

    print(" [警告] 部分旧进程可能未能完全退出，将继续尝试启动新服务...\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
