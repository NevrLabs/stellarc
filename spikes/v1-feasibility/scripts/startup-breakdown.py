# Attribute `wrangler check startup` CPU-profile self time to bundle packages.
# Line numbers come from the profiler's bundle; package boundaries from dist/worker.js
# (same wrangler/esbuild build, unminified) — verified by comparing line counts first.
import collections, json, re, sys

prof = json.load(open(sys.argv[1] if len(sys.argv) > 1 else ".data/startup.cpuprofile"))
src = open("dist/worker.js").read().split("\n")
marks = [(i, m.group(1)) for i, l in enumerate(src) if (m := re.match(r"^// ((?:node_modules/(?:@[^/]+/)?[^/]+)|src)/", l))]
nodes = {n["id"]: n for n in prof["nodes"]}
maxline = max((n["callFrame"]["lineNumber"] for n in prof["nodes"] if n["callFrame"]["url"].endswith("worker.js")), default=-1)
print(f"bundle lines: dist/worker.js={len(src)}  max profiled line={maxline + 1}")

def owner(n):
    cf = n["callFrame"]
    if not cf["url"].endswith("worker.js"):
        return cf["functionName"] or cf["url"] or "(native)"
    line = cf["lineNumber"]
    return max((m for m in marks if m[0] <= line), default=(0, "(prelude)"))[1]

self_us = collections.Counter()
for s, dt in zip(prof["samples"], prof["timeDeltas"]):
    self_us[owner(nodes[s])] += dt
total = sum(self_us.values())
for k, v in self_us.most_common(15):
    print(f"  {v / 1000:8.1f} ms  {100 * v / total:5.1f}%  {k}")
