"""Per-test collector homes and a fail-fast registry boundary for the suite."""
from functools import wraps
import os
from pathlib import Path
import tempfile
from unittest.mock import patch


def isolated_registry(cls):
    """Install private homes before a test's existing setUp, including imports."""
    setup = cls.setUp

    @wraps(setup)
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        environment = patch.dict(os.environ, {
            "HOME": str(root / "home"),
            "LAB_COLLECTOR_HOME": str(root / "collector"),
        })
        environment.start()
        self.addCleanup(environment.stop)
        setup(self)

    cls.setUp = setUp
    return cls


def guard_registry(module):
    """Guard each dynamically loaded feed, including reader/collector copies."""
    if hasattr(module, "ar"):
        guard_registry(module.ar)
    if hasattr(module, "af"):
        guard_registry(module.af)
    registry = getattr(module, "_CheckRegistry", None)
    if registry is None or getattr(registry, "_test_home_guard", False):
        return
    directory = registry._directory
    temporary = Path(tempfile.gettempdir()).resolve()

    def checked(create=False):
        value = os.environ.get("LAB_COLLECTOR_HOME")
        if value is None:
            home = os.environ.get("HOME")
            if home is None:
                raise AssertionError("registry home must stay under the temporary root")
            value = str(Path(home) / ".lab-collector")
        path = Path(value)
        if not path.is_absolute() or ".." in path.parts or temporary not in path.parents:
            raise AssertionError("registry home must stay under the temporary root")
        return directory(create=create)

    registry._directory = staticmethod(checked)
    registry._test_home_guard = True
