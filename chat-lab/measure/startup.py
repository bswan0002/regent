"""Compare whole CLI launch in alternating order. Give paths to two checkouts."""

import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

node = subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
dirs = sys.argv[1:3]


def version(d):
    start = time.monotonic_ns()
    subprocess.run(
        [node, "bin/regent.ts", "--version"],
        cwd=d,
        env=dict(PATH=os.environ["PATH"], LANG="en_US.UTF-8"),
        capture_output=True,
        check=True,
    )
    return (time.monotonic_ns() - start) / 1e6


for d in dirs:
    version(d)
runs = {d: [] for d in dirs}
for i in range(20):
    for d in dirs[:: 1 if i % 2 == 0 else -1]:
        runs[d].append(round(version(d), 2))
for d, a in runs.items():
    print(Path(d).name, statistics.median(a), sorted(a)[18], json.dumps(a))
