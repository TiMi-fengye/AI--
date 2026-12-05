#!/usr/bin/env python3
"""Publish the reviewed personnel template and building support permissions."""

import argparse
import contextlib
import datetime
import importlib.util
import json
import os
import pathlib
import signal
import stat
import sys
import tempfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "personnel_support_publication", pathlib.Path(__file__).with_name("apply-comp-time-import.py")
)
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
rel, base, helper, require, Refused = previous.rel, previous.base, previous.helper, previous.require, previous.Refused
APP, SERVICE, OWNER, HTML = rel.APP, rel.SERVICE, rel.OWNER, rel.HTML
AUTH = "server/auth-service.js"
PUBLIC = (
    "js/auth.js", "js/app.js", "js/permission.js", "js/attendance.js", "js/leave.js",
    "js/employees.js", "js/overtime.js", "js/employee-profile.js", "index.html"
)
CODE = (AUTH, *PUBLIC)
FILES = (*CODE, HTML)
MANIFEST = "deploy/personnel-support-release.json"
TEST = "tests/building-support-backend.test.js"
SUPPORT = (
    "server/approval-workflow.js", "server/approval-notifications.js", "server/comp-time-import.js"
)


def load_reviewed_manifest(source, digest):
    manifest = rel.regular_file(source / MANIFEST)
    require(manifest.stat().st_size <= 1024 * 1024, "Publication manifest exceeds the reviewed size")
    contents = manifest.read_bytes()
    require(rel.raw_hash(contents) == digest, "Publication manifest differs from the fixed release")
    try:
        release = json.loads(contents.decode("utf-8"), object_pairs_hook=base.unique_object)
    except (UnicodeError, ValueError):
        raise Refused("Invalid publication manifest")
    require(isinstance(release, dict) and set(release) == {"schemaVersion", "files"} and
            type(release["schemaVersion"]) is int and release["schemaVersion"] == 1 and
            isinstance(release["files"], dict) and set(release["files"]) == set(CODE),
            "Unexpected personnel publication inventory")
    for row in release["files"].values():
        require(isinstance(row, dict) and set(row) == {"beforeSha256", "afterSha256", "patches"} and
                all(isinstance(row[key], str) and rel.SHA.fullmatch(row[key]) for key in ("beforeSha256", "afterSha256")),
                "Invalid before or after digest")
        patches = row["patches"]
        require(isinstance(patches, list) and len(patches) <= 100 and
                (patches or row["beforeSha256"] == row["afterSha256"]), "Missing production patch")
        for patch in patches:
            require(isinstance(patch, dict) and set(patch) == {"old", "new"} and
                    all(isinstance(value, str) and "\0" not in value and "\r" not in value for value in patch.values()) and
                    patch["old"] and patch["new"] and patch["old"] != patch["new"], "Invalid publication patch")
    return release["files"]


def capture(paths, gid):
    contents = {}
    for name in paths:
        path = APP / name
        rel.protected_source(path, gid)
        contents[name] = rel.regular_file(path).read_bytes()
    return contents


def prepare_candidate(source, stage, manifest, original, support):
    candidates = {name: base.patch_source(original[name], manifest[name]) for name in CODE}
    candidates[HTML] = rel.regular_file(source / HTML).read_bytes()
    env = previous.clean_environment()
    env.update(TMPDIR=str(stage), TEMP=str(stage), TMP=str(stage))
    for name, data in {**candidates, **support}.items():
        target = stage / name
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(data)
        if name.endswith(".js"):
            helper.run(["node", "--check", target], env=env)
    env["HR_BUILDING_SUPPORT_AUTH_MODULE"] = str(stage / AUTH)
    helper.run(["node", "--test", rel.regular_file(source / TEST)], cwd=source, env=env)
    helper.run(["node", rel.regular_file(source / "scripts/generate-architecture.cjs"), "--check"], cwd=source, env=env)
    return candidates


def verify_publication(port, candidates, readonly):
    rel.status(port, readonly)
    origin = "http://127.0.0.1:" + str(port)
    for name in PUBLIC:
        code, data = helper.get(origin, "/" + name)
        require(code == 200 and data == candidates[name], "Published frontend differs: " + name)
    require(base.api_status(port, "GET", "/api/data/snapshot.json") == 401,
            "Anonymous personnel access boundary changed")
    require(base.api_status(port, "POST", "/api/auth/users") == (503 if readonly else 401),
            "Account administration boundary changed")
    require(helper.get(origin, "/" + AUTH)[0] == 404, "Private authentication code is publicly served")


def install(original, candidates, support, data, port, database, gid, timer, tools, tool_digest, backup, data_backup):
    changed, hold, stopped, committed, integrity = [], None, False, False, None

    def mark_commit():
        nonlocal committed
        committed = True

    try:
        require(capture(FILES, gid) == original, "Production source changed during preflight")
        previous.verify_support(support, gid)
        hold = rel.create_hold(gid)
        stopped = True
        helper.run(["systemctl", "stop", SERVICE])
        require(helper.system_value("ActiveState") == "inactive", "Application did not stop")
        integrity = {"files": rel.data_hashes(data), "sql": rel.stable_sql_digest(database, backup)}
        for name in FILES:
            if original[name] == candidates[name]:
                continue
            changed.append(name)
            rel.atomic_install(APP / name, candidates[name], gid)
            rel.protected_source(APP / name, gid)
            helper.run(["runuser", "-u", OWNER, "--", "test", "-r", APP / name])
        previous.verify_unchanged(data, database, integrity, backup, timer, tools, tool_digest, support, gid)
        helper.run(["systemctl", "start", SERVICE])
        verify_publication(port, candidates, True)
        require(helper.system_value("User") == OWNER, "Application service identity changed")
        require(capture(FILES, gid) == candidates, "Installed source differs from reviewed candidate")
        previous.verify_unchanged(data, database, integrity, backup, timer, tools, tool_digest, support, gid)
        (backup / "integrity-proof.json").write_text(json.dumps(integrity) + "\n", encoding="utf-8")
        rel.clear_hold(hold, on_commit=mark_commit)
        verify_publication(port, candidates, False)
        result = {
            "status": "PERSONNEL_SUPPORT_RELEASE_OK", "backup": str(backup), "dataBackup": data_backup,
            "installedFiles": changed, "storageModel": "relational", "serviceRestarted": True,
            "sourceProtected": True, "dailyBackupTimerPreserved": True,
            "businessDataWritten": False, "accountsAssigned": False,
            "sourceSha256": {name: rel.canonical_hash(candidates[name]) for name in CODE}
        }
        (backup / "PERSONNEL_SUPPORT_RELEASE_OK").write_text(json.dumps(result) + "\n", encoding="utf-8")
        return result
    except BaseException:
        if committed:
            (backup / "COMMITTED_NEEDS_ATTENTION").write_text("New code retained after opening writes.\n", encoding="utf-8")
            raise Refused("New code has been committed; review public checks without downgrading")
        try:
            if stopped:
                helper.run(["systemctl", "stop", SERVICE])
            if hold is not None:
                rel.hold_intact(hold)
            if integrity is not None:
                previous.verify_unchanged(data, database, integrity, backup, timer, tools, tool_digest, support, gid)
            previous.restore_code(original, candidates, changed, {}, gid)
            if hold is not None:
                rel.clear_hold(hold)
            if stopped:
                helper.run(["systemctl", "start", SERVICE])
                rel.status(port, False)
        except BaseException:
            (backup / "ROLLBACK_NEEDS_ATTENTION").write_text("Review the protected backup before resuming writes.\n", encoding="utf-8")
            raise Refused("Rollback requires administrator review")
        raise Refused("Publication failed; reviewed original code restored")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--expected-release-sha256", type=base.reviewed_hash, required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", action="store_true")
    modes.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    source = helper.checked_path(args.source, "dir")
    manifest = load_reviewed_manifest(source, args.expected_release_sha256)
    require(os.name == "posix" and os.geteuid() == 0, "Run as root on the existing Linux server")
    require(source != APP and APP not in source.parents and source not in APP.parents, "Release must be separate from the application")
    import grp
    gid = grp.getgrnam(OWNER).gr_gid
    with base.publication_lock() if args.apply else contextlib.nullcontext():
        with rel.MaintenanceLock(pathlib.Path("/run/hr-system-backup-install.lock")) if args.apply else contextlib.nullcontext():
            base.require_absent(rel.HOLD)
            data, port, database = helper.runtime()
            rel.status(port, False)
            for directory in (APP, APP / "server", APP / "js"):
                rel.protected_source(directory, gid, directory=True)
            originals, support = capture(FILES, gid), capture(SUPPORT, gid)
            timer = rel.timer_state()
            tool_digest = rel.raw_hash(rel.regular_file(rel.TOOL).read_bytes())
            tools = rel.backup_state(tool_digest)
            with tempfile.TemporaryDirectory(prefix="hr-personnel-support-") as temp:
                candidates = prepare_candidate(source, pathlib.Path(temp), manifest, originals, support)
                if args.apply:
                    data_backup = rel.full_daily_backup()
                    helper.checked_path(helper.BACKUPS)
                    helper.BACKUPS.mkdir(mode=0o700, exist_ok=True)
                    require(helper.BACKUPS.stat().st_uid == 0 and stat.S_IMODE(helper.BACKUPS.stat().st_mode) == 0o700,
                            "Publication backups must remain root-private")
                    backup = pathlib.Path(tempfile.mkdtemp(prefix=datetime.datetime.now().strftime("%Y-%m-%d-personnel-support-%H%M%S-"),
                                                            dir=helper.BACKUPS))
                    for folder, files in (("previous-code", originals), ("reviewed-code", candidates)):
                        for name, content in files.items():
                            output = backup / folder / name
                            output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                            output.write_bytes(content)
                            require(output.read_bytes() == content, "Publication code backup verification failed")
                    with rel.MaintenanceLock(pathlib.Path("/var/backups/hr-system/.daily-backup.lock")):
                        result = install(originals, candidates, support, data, port, database, gid, timer, tools,
                                         tool_digest, backup, data_backup)
                else:
                    result = {"status": "PERSONNEL_SUPPORT_RELEASE_CHECK", "readyToApply": True}
                print(json.dumps(result), flush=True)


if __name__ == "__main__":
    os.umask(0o077)

    def interrupted(_signum, _frame):
        raise KeyboardInterrupt()

    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), interrupted)
    try:
        main()
    except (Refused, OSError, KeyboardInterrupt) as error:
        print("Personnel support publication stopped: " + (str(error) if isinstance(error, Refused) else type(error).__name__),
              file=sys.stderr)
        sys.exit(1)
