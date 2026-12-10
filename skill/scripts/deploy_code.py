"""Fingerprint the collector's explicit local Python runtime, without executing it."""
import hashlib
from pathlib import Path


# Include this helper too: changing the fingerprint protocol changes the rollout.
# probe.py is loaded by collector.load_probe; its readers are never run here.
COLLECTOR_FILES = ("collector.py", "account_reader.py", "accounts_feed.py",
                   "lab_address.py", "probe.py", "deploy_code.py")


def collector_code(folder, files=COLLECTOR_FILES):
    digest = hashlib.sha256()
    try:
        for name in sorted(files):
            content = (Path(folder) / name).read_bytes()
            digest.update(name.encode("utf-8") + b"\0" + str(len(content)).encode("ascii")
                          + b"\0" + content)
    except OSError:
        return "unknown"
    return digest.hexdigest()[:12]
