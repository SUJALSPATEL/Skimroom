"""Runs request sequences through the public headroom.compress() function.

argv: input file, output file. State directories come from the environment.
"""
import json
import sys
import time

import headroom

with open(sys.argv[1], encoding="utf-8") as handle:
    work = json.load(handle)

config = headroom.CompressConfig(**work["config"])
sequences = []
for sequence in work["sequences"]:
    steps = []
    for body in sequence["bodies"]:
        request = json.loads(body)
        started = time.perf_counter()
        note = ""
        try:
            result = headroom.compress(request["messages"], model=request["model"], config=config)
            request["messages"] = result.messages
            note = ",".join(getattr(result, "transforms_applied", None) or [])
        except Exception as error:  # a crash is a result, not a reason to stop
            note = f"FAILED {type(error).__name__}: {error}"
        elapsed = (time.perf_counter() - started) * 1000
        text = json.dumps(request, ensure_ascii=False, separators=(",", ":"))
        steps.append({"body": text, "ms": elapsed, "note": note})
    sequences.append({"id": sequence["id"], "steps": steps})

with open(sys.argv[2], "w", encoding="utf-8") as handle:
    json.dump({"sequences": sequences}, handle)
