"""Fingerprint the collector's explicit local Python runtime, without executing it."""
import hashlib
import os
import stat


# Include this helper too: changing the fingerprint protocol changes the rollout.
# probe.py is loaded by collector.load_probe; its readers are never run here.
COLLECTOR_FILES = ("collector.py", "account_reader.py", "accounts_feed.py",
                   "lab_address.py", "probe.py", "deploy_code.py")


def collector_code(folder, files=COLLECTOR_FILES):
    digest = hashlib.sha256()
    total = 0
    try:
        # Pin the directory; plain names and O_NOFOLLOW confine every file open.
        names = tuple(files)
        for name in names:
            if (not isinstance(name, str) or not name or name == "." or ".." in name
                    or "/" in name or "\\" in name or "\0" in name):
                return "unknown"
            name.encode("utf-8")
        folder_fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            for name in sorted(names):
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                             dir_fd=folder_fd)
                try:
                    info = os.fstat(fd)
                    total += info.st_size
                    if (not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024
                            or total > 8 * 1024 * 1024):
                        return "unknown"
                    digest.update(name.encode("utf-8"))
                    digest.update(b"\0" + str(info.st_size).encode("ascii") + b"\0")
                    remaining = info.st_size
                    while True:
                        chunk = os.read(fd, min(65536, remaining + 1))
                        if not chunk:
                            if remaining:
                                return "unknown"
                            break
                        if len(chunk) > remaining:
                            return "unknown"
                        digest.update(chunk)
                        remaining -= len(chunk)
                finally:
                    os.close(fd)
        finally:
            os.close(folder_fd)
    except (OSError, ValueError, TypeError, UnicodeError):
        return "unknown"
    return digest.hexdigest()[:12]
