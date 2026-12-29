"""Prints the installed size of headroom-ai with the packages it needs, in bytes."""
import json
import re
from importlib.metadata import PackageNotFoundError, distribution

from packaging.requirements import Requirement

EXTRAS = ("proxy", "code", "mcp", "ml")
seen = {}


def visit(name, extras):
    key = re.sub(r"[-_.]+", "-", name).lower()
    if key in seen:
        return
    try:
        found = distribution(name)
    except PackageNotFoundError:
        return
    seen[key] = sum(path.stat().st_size for path in (file.locate() for file in found.files or []) if path.is_file())
    for text in found.requires or []:
        needed = Requirement(text)
        if needed.marker is None or any(needed.marker.evaluate({"extra": extra}) for extra in ("", *extras)):
            visit(needed.name, tuple(needed.extras))


visit("headroom-ai", EXTRAS)
visit("onnxruntime", ())
visit("transformers", ())
print(json.dumps({"package": seen.get("headroom-ai", 0), "withDependencies": sum(seen.values()), "packages": len(seen)}))
