"""Offline Linux installer checks. Only a temporary HOME and a fake systemd are used."""
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
NODE = Path(shutil.which("node")).resolve()

# Record only calls to the fake tools. A preflight must never invoke the bot.
FAKE = r"""#!/bin/bash
set -eu
u="$HOME/.config/systemd/user/livis-maus.service"
exists=0
if test -e "$u"; then exists=1; fi
echo "$0 $*" >>"$HOME/trace"
case "$0" in
  *loginctl)
    if [[ $1 = show-user ]]; then
      if test -e "$HOME/linger"; then echo yes; else echo no; fi
    elif [[ $1 = enable-linger ]]; then
      touch "$HOME/linger"
    else exit 64; fi
    exit;;
  *openmausbot) echo 'Unexpected CLI invocation' >&2; exit 52;;
esac
test "$1" == --user
shift
case "$1" in
  show)
    case "$3" in
      --property=FragmentPath) if test $exists = 1; then echo "$u"; fi;;
      --property=LoadState) if test $exists = 1; then echo loaded; else echo not-found; fi;;
      --property=MainPID) echo "$OWNER_PID";;
      --property=ExecMainStatus) if test -e "$HOME/fail"; then echo 78; else echo 0; fi;;
      --property=DropInPaths) :;;
      *) exit 67;;
    esac;;
  is-active) if test -f "$HOME/active"; then echo active; else echo inactive; exit 3; fi;;
  is-enabled) if test -f "$HOME/enabled"; then echo enabled; else echo disabled; exit 1; fi;;
  daemon-reload) :;;
  start) touch "$HOME/active";;
  stop) rm -f "$HOME/active";;
  enable) touch "$HOME/enabled"; if ! test -f "$HOME/fail"; then touch "$HOME/active"; fi;;
  disable) rm -f "$HOME/enabled" "$HOME/active";;
  *) exit 65;;
esac
"""

# Match the session written by app.mjs without invoking any authentication service.
SEED = """
import {openHome,openSession,Journal} from './src/state.mjs';
import {community} from './src/config.mjs';
import {parseSettings} from './src/maus.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
process.umask(0o077);
const dir = join(process.env.HOME,'.livis-maus');
const unlock = openHome(dir);
const identity = {agentId:'mock-agent',deviceId:'mock-device'};
const settings = parseSettings(JSON.parse(readFileSync('config/cli.json','utf8')));
const store = openSession(dir);
store.write({
  identity, settings, fields:community,
  tokens:{accessToken:'mock-access',refreshToken:'mock-refresh',expiresAt:Date.now()+1000000}
});
store.close();
const journal = new Journal(dir,identity);
journal.reserve('mock-job', 'mock-digest');
journal.pair('mock-job','mock-node','test');
journal.close();
unlock();
"""

def test_installer():
    with tempfile.TemporaryDirectory(prefix="livis-inst-") as folder:
        home = Path(folder)
        project = home / "project"
        (project / "config").mkdir(parents=True)
        for item in ("install.sh", "uninstall.sh", "LICENSE", "THIRD_PARTY_NOTICES.md", "service.mjs"):
            shutil.copy2(ROOT / item, project / item)
        for item in ("src", "vendor/ws"):
            shutil.copytree(ROOT / item, project / item)

        tools = home / "bin"
        tools.mkdir()
        for name in ("systemctl", "loginctl", "openmausbot"):
            path = tools / name
            path.write_text(FAKE)
            path.chmod(0o700)
        env = dict(PATH=f"{tools}:{NODE.parent}:/usr/bin:/bin", HOME=str(home), OWNER_PID=str(os.getpid()))

        def run(script="install.sh", success=True, **extra):
            result = sp.run(["bash", str(script)], cwd=project, capture_output=True,
                            text=True, env={**env, **extra}, timeout=15)
            assert (result.returncode == 0) == success, (result.returncode, result.stdout, result.stderr)
            return result.stdout + result.stderr

        cfg = {
            "mode": "cli",
            "command": str(tools / "openmausbot"),
            "defaultBotId": "mock-echo",
            "routes": [
                {"botId": "mock-nova", "names": ["Nova"]},
                {"botId": "mock-echo", "names": ["Echo", "回声"]},
            ],
            "acknowledgeBotPermissions": True,
        }
        config = project / "config/cli.json"
        config.write_text(json.dumps(cfg))
        assert ".livis-maus" in run(success=False)
        sp.run([NODE, "--input-type=module", "-e", SEED], cwd=project, check=True, env=env)
        db = home / ".livis-maus"
        state = {f.name:f.read_bytes() for f in db.glob("*.sqlite")}
        status = db / "service-status.json"
        status.write_text(json.dumps(dict(pid=os.getpid(), relay="connected", bots="ready", at=int(time.time()*1000))))
        status.chmod(0o600)
        unit = home / ".config/systemd/user/livis-maus.service"
        base = home / ".local/share/livis-maus"
        assert "LIVIS_USE_JEV" in run(success=False, LIVIS_USE_JEV="invalid")
        config.write_text(json.dumps({**cfg, "defaultBotId": "mock-nova"}))
        assert "预检未通过" in run(success=False)
        assert not unit.exists()
        config.write_text(json.dumps(cfg))

        out = run()
        assert "READY" in out and "linger=yes" in out and unit.exists()
        actual = unit.read_text()
        release = Path(next(line.split("=", 1)[1] for line in actual.splitlines()
                            if line.startswith("WorkingDirectory=")))
        for notice in ("LICENSE", "THIRD_PARTY_NOTICES.md", "vendor/ws/LICENSE"):
            assert (release / notice).read_bytes() == (ROOT / notice).read_bytes(), notice
        print("PASS project license and third-party notices included in installed release")
        assert "mock-" not in actual and "LIVIS_USE_JEV=0" in actual
        check = sp.run(["systemd-analyze", "verify", str(unit)], capture_output=True, text=True, timeout=10)
        assert check.returncode == 0, check.stderr
        print("PASS generated service unit and default privacy setting")
        out = run()
        assert "SAME" in out and "READY" in out
        assert "READY" in run(LIVIS_USE_JEV="1")
        assert "LIVIS_USE_JEV=1" in unit.read_text()
        print("PASS idempotence and explicit choice of Jev")

        prior = unit.read_bytes()
        flag = home / "fail"
        flag.touch()
        assert "ROLLBACK" in run(success=False)
        assert unit.read_bytes() == prior and (home / "active").exists()
        flag.unlink()
        assert "STOPPED" in run(base / "uninstall.sh")
        assert not unit.exists() and not (home / "active").exists() and not (home / "enabled").exists()
        flag.touch()
        assert "ROLLBACK" in run(success=False) and not unit.exists()
        flag.unlink()
        print("PASS upgrade rollback, stop and failed first install")
        unit.write_text("foreign unit\n")
        assert "同名" in run(success=False) and unit.read_text() == "foreign unit\n"
        assert all((db / name).read_bytes() == contents for name, contents in state.items())
        assert "openmausbot" not in (home / "trace").read_text()
        print("PASS unrelated unit and all user databases unchanged without calling OpenMausBot")


if __name__ == "__main__":
    test_installer()
