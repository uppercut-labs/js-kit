"""The host half of host-run.

The caller sends this file and one JSON request over ssh's standard input for every step, so the version on the host is
always the caller's, and no argument passes through a remote shell. `start` leaves a copy in the run's folder, and that
copy runs `supervise` in a session of its own: it waits for its turn, checks out the commit, runs the command under
limits, collects the results and records the exit code. It carries on when the connection drops.

Runs on Python 3.9 or later (the one that comes with Apple's Command Line Tools) with the standard library only, and
needs `git`, `ps` and `nice`. Nothing is ever stopped by name: only processes that descend from the run's own command,
matched by process id and start time.

    <root>/projects/<project>/repo.git       bare repository the caller pushes to
    <root>/projects/<project>/<lane>/tree    checkout kept between runs, used by one run at a time
    <root>/queue/<name>/<number>-<id>        tickets, in arrival order; a live run keeps its ticket locked
    <root>/runs/<id>/                        spec, state, log, notes and collected results of one run
"""

from __future__ import annotations

import fcntl
import glob
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO, Final

MARKER: Final[str] = "@host-run "
RUN_ID: Final[re.Pattern[str]] = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
COMMIT_ID: Final[re.Pattern[str]] = re.compile(r"[0-9a-f]{40,64}")
# What `df -g` counts in.
GIB: Final[int] = 1 << 30
CHUNK_BYTES: Final[int] = 1 << 16
TICK_SECONDS: Final[float] = 0.25
TRACK_SECONDS: Final[float] = 2.0
KILL_AFTER_SECONDS: Final[float] = 5.0
QUEUE_REPORT_SECONDS: Final[float] = 60.0
KEEP_FINISHED_SECONDS: Final[int] = 7 * 24 * 3600
START_WAIT_SECONDS: Final[float] = 30.0
STOP_WAIT_SECONDS: Final[float] = 40.0
# They name a connection that the run outlives, and make every `bash -c` read the account's .bashrc.
CONNECTION_VARIABLES: Final[tuple[str, ...]] = ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "SSH_AUTH_SOCK")
GIT: Final[tuple[str, ...]] = (
    "git",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.fsmonitor=false",
)


class AgentError(Exception):
    """Something the caller is told in one line."""


def object_of(value: object, name: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise AgentError(f"{name} must be an object")
    return {str(key): item for key, item in value.items()}


def text_of(data: dict[str, object], key: str, default: str | None = None) -> str:
    value: object = data.get(key, default)
    if not isinstance(value, str):
        raise AgentError(f"{key} must be text")
    return value


def number_of(data: dict[str, object], key: str, default: float = 0.0) -> float:
    value: object = data.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise AgentError(f"{key} must be a number")
    return float(value)


def texts_of(data: dict[str, object], key: str) -> list[str]:
    value: object = data.get(key, [])
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise AgentError(f"{key} must be a list of texts")
    return [str(item) for item in value]


def text_map_of(data: dict[str, object], key: str) -> dict[str, str]:
    return {name: text_of({name: value}, name) for name, value in object_of(data.get(key, {}), key).items()}


def root_of(request: dict[str, object]) -> Path:
    root: Path = Path(text_of(request, "root")).expanduser()
    if not root.is_absolute():
        raise AgentError(f"the root folder must be absolute or start with ~/, not {root}")
    return root


def run_folder(request: dict[str, object]) -> Path:
    run_id: str = text_of(request, "id")
    if RUN_ID.fullmatch(run_id) is None:
        raise AgentError(f"not a run id: {run_id}")
    return root_of(request) / "runs" / run_id


def read_json(path: Path) -> dict[str, object]:
    decoded: object = json.loads(path.read_text(encoding="utf-8"))
    return object_of(decoded, path.name)


def write_json(path: Path, value: object) -> None:
    """Replace the file in one step, so a reader sees the old text or the new one and never half of either."""
    part: Path = path.with_name(path.name + ".new")
    part.write_text(json.dumps(value), encoding="utf-8")
    os.replace(part, path)


def reply(value: dict[str, object]) -> None:
    """Answer the caller. The marker sets the line apart from anything a login shell prints first."""
    sys.stdout.write(MARKER + json.dumps(value) + "\n")
    sys.stdout.flush()


# Locks. A flock belongs to the open file, so the system lets it go however its process ends, and a child never holds it
# because Python opens files as not inheritable.


def lock_file(path: Path, wait: bool) -> int | None:
    """An open, locked descriptor for the file, or None when another process holds it and `wait` is off."""
    descriptor: int = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        os.close(descriptor)
        return None
    return descriptor


def is_locked(path: Path) -> bool:
    """Whether a live process holds the file. A file that is gone is held by nobody."""
    try:
        descriptor: int = os.open(path, os.O_RDWR)
    except FileNotFoundError:
        return False
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    finally:
        os.close(descriptor)
    return False


# Processes.


@dataclass(frozen=True)
class ProcessRow:
    pid: int
    parent: int
    group: int
    started: str


def list_processes() -> dict[int, ProcessRow]:
    """Every process that is still running. One that has ended and only waits to be collected is left out."""
    listed: subprocess.CompletedProcess[str] = subprocess.run(
        ["ps", "-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
        env={**os.environ, "LC_ALL": "C"},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    rows: dict[int, ProcessRow] = {}
    for line in listed.stdout.splitlines():
        parts: list[str] = line.split(None, 4)
        if len(parts) == 5 and not parts[3].startswith("Z"):
            pid: int = int(parts[0])
            rows[pid] = ProcessRow(pid, int(parts[1]), int(parts[2]), " ".join(parts[4].split()))
    return rows


def members_of(known: dict[int, str], group: int | None) -> dict[int, str]:
    """The run's live processes as pid to start time.

    They are the command's process group, everything seen earlier that is still the same process, and everything that
    descends from those. A browser that moves to a session of its own is found because it was seen as a child before.
    """
    rows: dict[int, ProcessRow] = list_processes()
    children: dict[int, list[int]] = {}
    for row in rows.values():
        children.setdefault(row.parent, []).append(row.pid)
    waiting: list[int] = [
        row.pid for row in rows.values() if row.group == group or known.get(row.pid, "") == row.started
    ]
    members: dict[int, str] = {}
    while waiting:
        pid: int = waiting.pop()
        if pid in members or pid in (1, os.getpid()):
            continue
        members[pid] = rows[pid].started
        waiting.extend(children.get(pid, []))
    return members


def send_signal(pids: list[int], number: signal.Signals) -> None:
    for pid in pids:
        try:
            os.kill(pid, number)
        except ProcessLookupError:
            continue
        except PermissionError:
            continue


def stop_members(known: dict[int, str], group: int | None) -> list[int]:
    """End the run's processes, politely and then not. Returns the ones that were still there."""
    found: dict[int, str] = members_of(known, group)
    first: list[int] = sorted(found)
    if not first:
        return []
    send_signal(first, signal.SIGTERM)
    deadline: float = time.monotonic() + KILL_AFTER_SECONDS
    while time.monotonic() < deadline:
        time.sleep(TICK_SECONDS)
        left: dict[int, str] = members_of({**known, **found}, group)
        found.update(left)
        if not left:
            return first
    send_signal(sorted(members_of({**known, **found}, group)), signal.SIGKILL)
    return first


# The state of a run.


@dataclass
class State:
    """What `state.json` holds. `phase` is waiting, running or finished; the rest is set once finished."""

    phase: str = "waiting"
    pid: int = 0
    since: float = field(default_factory=time.time)
    outcome: str = ""
    code: int = 0
    log_bytes: int = 0
    missing: list[str] = field(default_factory=list)

    def save(self, folder: Path) -> None:
        write_json(folder / "state.json", self.__dict__)


def load_state(folder: Path) -> State:
    data: dict[str, object] = read_json(folder / "state.json")
    return State(
        phase=text_of(data, "phase"),
        pid=int(number_of(data, "pid")),
        since=number_of(data, "since"),
        outcome=text_of(data, "outcome"),
        code=int(number_of(data, "code")),
        log_bytes=int(number_of(data, "log_bytes")),
        missing=texts_of(data, "missing"),
    )


def add_note(folder: Path, text: str) -> None:
    with open(folder / "notes.log", "a", encoding="utf-8") as notes:
        notes.write(" ".join(text.split()) + "\n")


def settle_if_dead(folder: Path) -> State | None:
    """The run's state, or None when it never started.

    A supervisor that was killed leaves its lock free and its state unfinished. Whatever it had running is stopped here,
    because the next run needs the checkout, and the run is recorded as killed.
    """
    if not (folder / "state.json").exists():
        return None
    descriptor: int | None = lock_file(folder / "alive", wait=False)
    if descriptor is None:
        return load_state(folder)
    try:
        state: State = load_state(folder)
        if state.phase == "finished":
            return state
        processes: Path = folder / "processes.json"
        known: dict[int, str] = {}
        if processes.exists():
            known = {int(pid): started for pid, started in text_map_of({"all": read_json(processes)}, "all").items()}
        stopped: list[int] = stop_members(known, None)
        left: str = f"; stopped what it left running ({len(stopped)} processes)" if stopped else ""
        add_note(folder, f"the run was killed on the host before it finished{left}")
        state.phase = "finished"
        state.outcome = "killed"
        state.code = 255
        state.log_bytes = (folder / "run.log").stat().st_size
        state.save(folder)
        return state
    finally:
        os.close(descriptor)


# The queue.


@dataclass(frozen=True)
class Resource:
    """Something runs take turns on: a lane's checkout, or a named slot that a few runs share."""

    name: str
    size: int


@dataclass(frozen=True)
class Turn:
    has_turn: bool
    place: int
    holder: str


def ticket_folder(root: Path, resource: Resource) -> Path:
    folder: Path = root / "queue" / resource.name
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def live_tickets(root: Path, folder: Path) -> list[Path]:
    """The tickets of runs that still exist, oldest first. The caller holds the folder's lock."""
    live: list[Path] = []
    for ticket in sorted(folder.glob("[0-9]*-*")):
        if is_locked(ticket):
            live.append(ticket)
            continue
        settle_if_dead(root / "runs" / ticket.name.split("-", 1)[1])
        ticket.unlink(missing_ok=True)
    return live


def take_ticket(root: Path, resource: Resource, run_id: str) -> tuple[Path, int]:
    """Join the queue. The number is given out and the ticket locked under one lock, so order cannot be disputed."""
    folder: Path = ticket_folder(root, resource)
    gate: int | None = lock_file(folder / "lock", wait=True)
    try:
        counter: Path = folder / "last"
        number: int = int(counter.read_text(encoding="utf-8")) + 1 if counter.exists() else 1
        ticket: Path = folder / f"{number:012d}-{run_id}"
        held: int | None = lock_file(ticket, wait=True)
        write_json(counter, number)
    finally:
        if gate is not None:
            os.close(gate)
    if held is None:
        raise AgentError(f"could not lock {ticket}")
    return ticket, held


def look_at_queue(root: Path, resource: Resource, ticket: Path) -> Turn:
    folder: Path = ticket_folder(root, resource)
    gate: int | None = lock_file(folder / "lock", wait=True)
    try:
        tickets: list[Path] = live_tickets(root, folder)
    finally:
        if gate is not None:
            os.close(gate)
    ahead: int = sum(1 for other in tickets if other.name < ticket.name)
    holder: str = tickets[0].name.split("-", 1)[1] if ahead > 0 else ""
    return Turn(ahead < resource.size, ahead - resource.size + 1, holder)


def waiting_in(root: Path, resource: Resource) -> int:
    folder: Path = root / "queue" / resource.name
    return sum(1 for ticket in folder.glob("[0-9]*-*") if is_locked(ticket)) if folder.exists() else 0


# The supervisor.


@dataclass(frozen=True)
class Spec:
    """One run, as the caller asked for it."""

    run_id: str
    root: Path
    project: str
    lane: str
    commit: str
    base: str
    directory: str
    command: tuple[str, ...]
    slots: tuple[Resource, ...]
    pull: tuple[str, ...]
    pull_optional: tuple[str, ...]
    time_limit: float
    idle_limit: float
    wait_limit: float
    grace: float
    nice: int
    is_clean: bool
    is_detached: bool

    @property
    def folder(self) -> Path:
        return self.root / "runs" / self.run_id

    @property
    def repository(self) -> Path:
        return self.root / "projects" / self.project / "repo.git"

    @property
    def tree(self) -> Path:
        return self.root / "projects" / self.project / self.lane / "tree"

    @property
    def resources(self) -> tuple[Resource, ...]:
        """The lane first, then the slots by name: every run asks in the same order, so two never wait on each other."""
        lane: Resource = Resource(f"lane.{self.project}.{self.lane}", 1)
        return (lane, *sorted(self.slots, key=slot_name))


def slot_name(resource: Resource) -> str:
    return resource.name


def name_of(data: dict[str, object], key: str) -> str:
    value: str = text_of(data, key)
    if RUN_ID.fullmatch(value) is None:
        raise AgentError(f"{key} may hold letters, digits, dot, dash and underscore, not: {value}")
    return value


def inner_path(value: str, name: str) -> str:
    """A path or pattern that stays inside the checkout."""
    if value.startswith(("/", "~")) or ".." in value.split("/"):
        raise AgentError(f"{name} must stay inside the project: {value}")
    return value


def parse_spec(request: dict[str, object]) -> Spec:
    commit: str = text_of(request, "commit")
    if COMMIT_ID.fullmatch(commit) is None:
        raise AgentError(f"not a commit id: {commit}")
    command: list[str] = texts_of(request, "command")
    if not command:
        raise AgentError("there is no command to run")
    slots: list[Resource] = []
    for name, size in object_of(request.get("slots", {}), "slots").items():
        count: int = int(number_of({name: size}, name))
        if RUN_ID.fullmatch(name) is None or count < 1:
            raise AgentError(f"not a slot: {name}")
        slots.append(Resource(f"slot.{name}", count))
    return Spec(
        run_id=name_of(request, "id"),
        root=root_of(request),
        project=name_of(request, "project"),
        lane=name_of(request, "lane"),
        commit=commit,
        base=text_of(request, "base", ""),
        directory=inner_path(text_of(request, "directory", "."), "the folder"),
        command=tuple(command),
        slots=tuple(slots),
        pull=tuple(inner_path(item, "a result") for item in texts_of(request, "pull")),
        pull_optional=tuple(inner_path(item, "a result") for item in texts_of(request, "pullOptional")),
        time_limit=number_of(request, "timeLimit"),
        idle_limit=number_of(request, "idleLimit"),
        wait_limit=number_of(request, "waitLimit", -1),
        grace=number_of(request, "grace", 300),
        nice=int(number_of(request, "nice", 10)),
        is_clean=request.get("clean") is True,
        is_detached=request.get("detached") is True,
    )


class RunEnded(Exception):
    """The run ends here, with this outcome and exit code."""

    def __init__(self, outcome: str, code: int, note: str) -> None:
        super().__init__(note)
        self.outcome: str = outcome
        self.code: int = code


def span(seconds: float) -> str:
    whole: int = round(seconds)
    if whole >= 3600:
        return f"{whole // 3600}h {whole % 3600 // 60:02d}m"
    return f"{whole // 60}m {whole % 60:02d}s" if whole >= 60 else f"{whole}s"


class Supervisor:
    """Owns one run from its place in the queue to its recorded exit code."""

    def __init__(self, spec: Spec, environment: dict[str, str]) -> None:
        self.spec: Spec = spec
        self._environment: dict[str, str] = environment
        self._state: State = State(pid=os.getpid())
        self._held: list[int] = []
        self._tickets: list[Path] = []
        self._known: dict[int, str] = {}
        self._group: int | None = None
        self._is_stopped: bool = False

    def request_stop(self, _number: int, _frame: object) -> None:
        self._is_stopped = True

    def run(self) -> None:
        """Do the run and always leave a finished state behind."""
        folder: Path = self.spec.folder
        alive: int | None = lock_file(folder / "alive", wait=False)
        if alive is None:
            return
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(number, self.request_stop)
        self._state.save(folder)
        try:
            self._wait_for_turn()
            self._check_out()
            code: int = self._run_and_collect()
            self._state.outcome = "finished"
            self._state.code = code
        except RunEnded as ending:
            add_note(folder, str(ending))
            self._state.outcome = ending.outcome
            self._state.code = ending.code
        except (OSError, AgentError, subprocess.SubprocessError) as error:
            add_note(folder, f"the run could not go on: {error}")
            self._state.outcome = "setup-failed"
            self._state.code = 255
        self._forget_commit()
        self._state.log_bytes = (folder / "run.log").stat().st_size
        self._state.phase = "finished"
        self._state.save(folder)
        for ticket in self._tickets:
            ticket.unlink(missing_ok=True)

    def _check_caller(self) -> None:
        if self._is_stopped:
            raise RunEnded("stopped", 130, "the run was stopped")
        if self.spec.is_detached:
            return
        unseen: float = time.time() - (self.spec.folder / "beat").stat().st_mtime
        if unseen > self.spec.grace:
            raise RunEnded("caller-gone", 255, f"nobody has followed the run for {span(unseen)}, so it was stopped")

    def _wait_for_turn(self) -> None:
        started: float = time.monotonic()
        for resource in self.spec.resources:
            ticket, held = take_ticket(self.spec.root, resource, self.spec.run_id)
            self._tickets.append(ticket)
            self._held.append(held)
            reported: Turn | None = None
            reported_at: float = 0.0
            while True:
                turn: Turn = look_at_queue(self.spec.root, resource, ticket)
                if turn.has_turn:
                    break
                self._check_caller()
                waited: float = time.monotonic() - started
                if 0 <= self.spec.wait_limit <= waited:
                    note: str = f"gave up waiting for {resource.name} after {span(waited)}; run {turn.holder} has it"
                    raise RunEnded("wait-limit", 75, note)
                if turn != reported or time.monotonic() - reported_at >= QUEUE_REPORT_SECONDS:
                    add_note(
                        self.spec.folder,
                        f"waiting for {resource.name}, place {turn.place}; {self._describe(turn.holder)}",
                    )
                    reported = turn
                    reported_at = time.monotonic()
                time.sleep(TICK_SECONDS * 2)

    def _describe(self, run_id: str) -> str:
        folder: Path = self.spec.root / "runs" / run_id
        try:
            command: str = " ".join(texts_of(read_json(folder / "spec.json"), "command"))
            held: float = time.time() - load_state(folder).since
        except (OSError, ValueError, AgentError):
            return f"run {run_id} has it"
        return f"run {run_id} ({command[:80]}) has it, for {span(held)}"

    def _git(self, folder: Path, *arguments: str) -> None:
        result: subprocess.CompletedProcess[str] = subprocess.run(
            [*GIT, "-C", str(folder), *arguments],
            env={**os.environ, "GIT_LFS_SKIP_SMUDGE": "1", "GIT_TERMINAL_PROMPT": "0"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            errors="replace",
            check=False,
        )
        if result.returncode != 0:
            raise AgentError(f"git {arguments[0]} failed: {' '.join(result.stderr.split())[-400:]}")

    def _check_out(self) -> None:
        """Make the lane's checkout exactly the commit. Files the project ignores (build caches) stay unless `clean`."""
        spec: Spec = self.spec
        self._git(spec.repository, "cat-file", "-e", f"{spec.commit}^{{commit}}")
        gate: int | None = lock_file(spec.repository.parent / "lock", wait=True)
        try:
            if not self._is_checkout():
                shutil.rmtree(spec.tree, ignore_errors=True)
                self._git(spec.repository, "worktree", "prune")
                self._git(
                    spec.repository,
                    "worktree",
                    "add",
                    "--force",
                    "--detach",
                    "--no-checkout",
                    str(spec.tree),
                    spec.commit,
                )
        finally:
            if gate is not None:
                os.close(gate)
        # The lane is ours, so an index lock can only be left over from a run that was killed during its checkout.
        for left in (spec.repository / "worktrees").glob("*/index.lock"):
            # Git writes the path without symbolic links, and a root such as macOS's /var has one.
            owner: Path = Path((left.parent / "gitdir").read_text(encoding="utf-8").strip())
            if owner.resolve() == (spec.tree / ".git").resolve():
                left.unlink()
        self._git(spec.tree, "checkout", "--quiet", "--force", "--detach", spec.commit)
        self._git(spec.tree, "reset", "--quiet", "--hard", spec.commit)
        self._git(spec.tree, "clean", "-ffdq", *(["-x"] if spec.is_clean else []))
        self._git(spec.repository, "update-ref", f"refs/host-run/last/{spec.lane}", spec.commit)

    def _is_checkout(self) -> bool:
        if not (self.spec.tree / ".git").is_file():
            return False
        try:
            self._git(self.spec.tree, "rev-parse", "--git-dir")
        except AgentError:
            return False
        return True

    def _forget_commit(self) -> None:
        try:
            self._git(self.spec.repository, "update-ref", "-d", f"refs/host-run/run/{self.spec.run_id}")
        except AgentError as error:
            add_note(self.spec.folder, str(error))

    def _track(self) -> None:
        members: dict[int, str] = members_of(self._known, self._group)
        if members != self._known:
            self._known = members
            write_json(self.spec.folder / "processes.json", members)

    def _start_command(self, log: BinaryIO) -> subprocess.Popen[bytes]:
        work: Path = self.spec.tree / self.spec.directory
        if not work.is_dir():
            raise AgentError(f"there is no folder {self.spec.directory} in {self.spec.commit[:12]}")
        environment: dict[str, str] = {
            **self._environment,
            "HOST_RUN_ID": self.spec.run_id,
            "HOST_RUN_COMMIT": self.spec.commit,
            "HOST_RUN_BASE": self.spec.base,
        }
        return subprocess.Popen(
            ["nice", "-n", str(self.spec.nice), *self.spec.command],
            cwd=work,
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )

    def _run_command(self) -> int:
        folder: Path = self.spec.folder
        self._state.phase = "running"
        self._state.since = time.time()
        self._state.save(folder)
        with open(folder / "run.log", "ab", buffering=0) as log:
            process: subprocess.Popen[bytes] = self._start_command(log)
            self._group = process.pid
            self._track()
            try:
                code: int = self._watch(process)
            finally:
                left: list[int] = stop_members(self._known, self._group)
                process.wait()
        if left:
            add_note(folder, f"stopped {len(left)} processes that the command left running")
        return code if code >= 0 else 128 - code

    def _run_and_collect(self) -> int:
        """Run the command, and collect the results of a run that a limit ended too: its reports say why."""
        try:
            code: int = self._run_command()
        except RunEnded as ending:
            if ending.outcome in ("time-limit", "idle-limit"):
                self._collect()
            raise
        self._collect()
        return code

    def _watch(self, process: subprocess.Popen[bytes]) -> int:
        """Wait for the command, looking at the caller and the limits as time passes."""
        log: Path = self.spec.folder / "run.log"
        started: float = time.monotonic()
        tracked_at: float = started
        output_at: float = started
        size: int = 0
        while True:
            code: int | None = process.poll()
            if code is not None:
                return code
            now: float = time.monotonic()
            current: int = log.stat().st_size
            if current != size:
                size = current
                output_at = now
            self._check_caller()
            if 0 < self.spec.time_limit <= now - started:
                limit: str = span(self.spec.time_limit)
                raise RunEnded("time-limit", 124, f"time limit: the command ran longer than {limit} and was stopped")
            if 0 < self.spec.idle_limit <= now - output_at:
                quiet: str = span(self.spec.idle_limit)
                raise RunEnded(
                    "idle-limit", 125, f"idle limit: the command printed nothing for {quiet} and was stopped"
                )
            if now - tracked_at >= TRACK_SECONDS:
                self._track()
                tracked_at = now
            time.sleep(TICK_SECONDS)

    def _collect(self) -> None:
        """Copy the results out of the checkout while it is still ours: the next run may start as soon as we let go."""
        work: Path = self.spec.tree / self.spec.directory
        target: Path = self.spec.folder / "results"
        for pattern in (*self.spec.pull, *self.spec.pull_optional):
            files: set[Path] = set()
            for name in glob.glob(str(Path(glob.escape(str(work))) / pattern), recursive=True):
                path: Path = Path(name)
                files.update(path.rglob("*") if path.is_dir() else [path])
            wanted: list[Path] = [file for file in sorted(files) if file.is_file()]
            for file in wanted:
                copy: Path = target / file.relative_to(work)
                copy.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(file, copy)
            if not wanted and pattern in self.spec.pull:
                self._state.missing.append(pattern)


def supervise(folder: Path) -> None:
    spec: Spec = parse_spec(read_json(folder / "spec.json"))
    Supervisor(spec, dict(os.environ)).run()


# What the caller asks for.


def probe(request: dict[str, object]) -> None:
    """Look at the host without changing it, and say what stops a run there."""
    root: Path = root_of(request)
    mount: str = text_of(request, "mount", "")
    if mount and not Path(mount).expanduser().is_mount():
        raise AgentError(f"{mount} is not mounted")
    if shutil.which("git") is None:
        raise AgentError("git is not installed")
    nearest: Path = root
    while not nearest.exists():
        nearest = nearest.parent
    free_gb: float = shutil.disk_usage(nearest).free / GIB
    wanted: float = number_of(request, "minFreeGb")
    if free_gb < wanted:
        raise AgentError(f"{free_gb:.0f} GB free at {nearest}, under the {wanted:.0f} GB this host must keep")
    lane: Resource = Resource(f"lane.{name_of(request, 'project')}.{name_of(request, 'lane')}", 1)
    waiting: int = waiting_in(root, lane)
    for name, size in object_of(request.get("slots", {}), "slots").items():
        count: int = max(1, int(number_of({name: size}, name)))
        waiting += max(0, waiting_in(root, Resource(f"slot.{name}", count)) - count + 1)
    reply({"ok": True, "load": os.getloadavg()[0], "cores": os.cpu_count() or 1, "waiting": waiting, "freeGb": free_gb})


def prepare(request: dict[str, object]) -> None:
    """Make the repository the caller pushes to, and clear out runs nobody came back for."""
    root: Path = root_of(request)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    prune_runs(root)
    repository: Path = root / "projects" / name_of(request, "project") / "repo.git"
    repository.parent.mkdir(parents=True, exist_ok=True)
    gate: int | None = lock_file(repository.parent / "lock", wait=True)
    try:
        if not (repository / "ready").exists():
            subprocess.run([*GIT, "init", "--quiet", "--bare", str(repository)], check=True, stdin=subprocess.DEVNULL)
            for setting in ("receive.shallowUpdate=true", "core.logAllRefUpdates=false"):
                name, value = setting.split("=")
                subprocess.run([*GIT, "-C", str(repository), "config", name, value], check=True)
            (repository / "ready").touch()
    finally:
        if gate is not None:
            os.close(gate)
    reply({"ok": True, "repository": str(repository)})


def prune_runs(root: Path) -> None:
    for folder in (root / "runs").glob("*"):
        old: bool = time.time() - folder.stat().st_mtime > KEEP_FINISHED_SECONDS
        if not old:
            continue
        state: State | None = settle_if_dead(folder)
        if state is None or state.phase == "finished":
            shutil.rmtree(folder, ignore_errors=True)


def start(request: dict[str, object], source: bytes) -> None:
    """Start the supervisor. Asking twice for one id is safe: the caller retries when the answer was lost."""
    folder: Path = run_folder(request)
    parse_spec(request)
    additions: dict[str, str] = {**text_map_of(request, "environment"), **text_map_of(request, "secrets")}
    paths: list[str] = [str(Path(item).expanduser()) for item in texts_of(request, "path")]
    if not (folder / "state.json").exists():
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        spec: dict[str, object] = {key: value for key, value in request.items() if key not in ("secrets", "do")}
        write_json(folder / "spec.json", spec)
        for name in ("run.log", "notes.log", "beat"):
            (folder / name).touch(mode=0o600)
        agent: Path = folder / "host_agent.py"
        agent.write_bytes(source)
        environment: dict[str, str] = {
            name: value for name, value in os.environ.items() if name not in CONNECTION_VARIABLES
        }
        for name, value in additions.items():
            environment[name] = str(Path(value).expanduser()) if value == "~" or value.startswith("~/") else value
        environment["PATH"] = os.pathsep.join([*paths, os.environ.get("PATH", os.defpath)])
        with open(folder / "supervisor.log", "ab") as log:
            subprocess.Popen(
                [*keep_awake(), sys.executable, str(agent), "supervise", str(folder)],
                cwd=folder,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=log,
                start_new_session=True,
            )
    deadline: float = time.monotonic() + START_WAIT_SECONDS
    while not (folder / "state.json").exists():
        if time.monotonic() > deadline:
            raise AgentError(
                "the run did not start: "
                + (folder / "supervisor.log").read_text(encoding="utf-8", errors="replace")[-400:]
            )
        time.sleep(0.05)
    reply({"ok": True})


def keep_awake() -> tuple[str, ...]:
    """On a Mac, hold idle sleep off for as long as the supervisor lives."""
    return ("caffeinate", "-i") if shutil.which("caffeinate") is not None else ()


def control(value: dict[str, object]) -> None:
    sys.stderr.write(MARKER + json.dumps(value) + "\n")
    sys.stderr.flush()


def read_beats(folder: Path) -> None:
    """Note that the caller is there each time it sends a line. The end of the input means the connection is gone."""
    while sys.stdin.buffer.readline() != b"":
        os.utime(folder / "beat")
    os._exit(0)


def follow(request: dict[str, object]) -> None:
    """Stream the log from an offset on standard output, and notes and the final state as marked lines on standard error."""
    folder: Path = run_folder(request)
    if settle_if_dead(folder) is None:
        raise AgentError(f"there is no run {folder.name} here")
    log_offset: int = int(number_of(request, "logOffset"))
    note_offset: int = int(number_of(request, "noteOffset"))
    os.utime(folder / "beat")
    reply({"ok": True})
    threading.Thread(target=read_beats, args=(folder,), daemon=True).start()
    with open(folder / "run.log", "rb") as log, open(folder / "notes.log", "rb") as notes:
        log.seek(log_offset)
        notes.seek(note_offset)
        while True:
            state: State | None = settle_if_dead(folder)
            if state is None:
                raise AgentError(f"run {folder.name} was removed while it was followed")
            while True:
                chunk: bytes = log.read(CHUNK_BYTES)
                if not chunk:
                    break
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
            for line in notes:
                control({"note": line.decode("utf-8", "replace").rstrip("\n"), "noteOffset": note_offset + len(line)})
                note_offset += len(line)
            if state.phase == "finished":
                control(
                    {
                        "outcome": state.outcome,
                        "code": state.code,
                        "logBytes": state.log_bytes,
                        "missing": state.missing,
                        "results": (folder / "results").exists(),
                    }
                )
                return
            time.sleep(TICK_SECONDS)


def checksum_of(files: list[Path]) -> str:
    """One SHA-256 over the bytes of every file in order."""
    digest: hashlib._Hash = hashlib.sha256()
    for file in files:
        with open(file, "rb") as content:
            while chunk := content.read(CHUNK_BYTES):
                digest.update(chunk)
    return digest.hexdigest()


def results(request: dict[str, object]) -> None:
    """Send the collected files: a list with sizes and one checksum, then every file's bytes in that order."""
    folder: Path = run_folder(request) / "results"
    files: list[Path] = sorted(item for item in folder.rglob("*") if item.is_file())
    listed: list[dict[str, object]] = [
        {
            "path": file.relative_to(folder).as_posix(),
            "size": file.stat().st_size,
            "executable": os.access(file, os.X_OK),
        }
        for file in files
    ]
    reply({"ok": True, "files": listed, "sha256": checksum_of(files)})
    for file in files:
        with open(file, "rb") as content:
            shutil.copyfileobj(content, sys.stdout.buffer, CHUNK_BYTES)
    sys.stdout.buffer.flush()


def stop(request: dict[str, object]) -> None:
    folder: Path = run_folder(request)
    state: State | None = settle_if_dead(folder)
    if state is None:
        raise AgentError(f"there is no run {folder.name} here")
    if state.phase != "finished":
        send_signal([state.pid], signal.SIGTERM)
    deadline: float = time.monotonic() + STOP_WAIT_SECONDS
    while state is not None and state.phase != "finished":
        if time.monotonic() > deadline:
            raise AgentError(f"run {folder.name} has not ended after {span(STOP_WAIT_SECONDS)}")
        time.sleep(TICK_SECONDS)
        state = settle_if_dead(folder)
    reply({"ok": True, "outcome": state.outcome if state is not None else ""})


def forget(request: dict[str, object]) -> None:
    folder: Path = run_folder(request)
    state: State | None = settle_if_dead(folder)
    if state is not None and state.phase != "finished":
        raise AgentError(f"run {folder.name} is still going")
    shutil.rmtree(folder, ignore_errors=True)
    reply({"ok": True})


def list_runs(request: dict[str, object]) -> None:
    runs: list[dict[str, object]] = []
    for folder in sorted((root_of(request) / "runs").glob("*")):
        state: State | None = settle_if_dead(folder)
        if state is None:
            continue
        spec: dict[str, object] = read_json(folder / "spec.json")
        runs.append(
            {
                "id": folder.name,
                "project": spec.get("project"),
                "lane": spec.get("lane"),
                "command": spec.get("command"),
                "phase": state.phase,
                "outcome": state.outcome,
                "code": state.code,
                "seconds": round(time.time() - state.since),
            }
        )
    reply({"ok": True, "runs": runs})


def answer(source: bytes) -> int:
    """Handle the one request on standard input."""
    try:
        decoded: object = json.loads(sys.stdin.buffer.readline())
        request: dict[str, object] = object_of(decoded, "the request")
        action: str = text_of(request, "do")
        if action == "start":
            start(request, source)
        elif action == "probe":
            probe(request)
        elif action == "prepare":
            prepare(request)
        elif action == "follow":
            follow(request)
        elif action == "results":
            results(request)
        elif action == "stop":
            stop(request)
        elif action == "forget":
            forget(request)
        elif action == "list":
            list_runs(request)
        else:
            raise AgentError(f"unknown request: {action}")
    except BrokenPipeError:
        return 1
    except (AgentError, OSError, ValueError, subprocess.SubprocessError) as error:
        reply({"ok": False, "error": str(error)})
        return 1
    return 0


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "supervise":
    supervise(Path(sys.argv[2]))
