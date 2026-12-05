import io, json, os, tarfile, time, fnmatch, hashlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "dist")
pkg = json.load(io.open(os.path.join(ROOT, "package.json"), encoding="utf-8"))
name, version = pkg["name"], pkg["version"]
os.makedirs(OUT_DIR, exist_ok=True)
tgz = os.path.join(OUT_DIR, f"{name}-{version}.tgz")

patterns = pkg.get("files", []) + ["package.json", "README.md", "LICENSE"]
skip_dirs = {"node_modules", "__pycache__", ".git"}
skip_files = {".DS_Store", "Thumbs.db"}

def keep(rel):
    if not patterns:
        return True
    for pat in patterns:
        if fnmatch.fnmatch(rel, pat) or rel == pat or rel.startswith(pat.rstrip("/") + "/"):
            return True
    return False

files = []
for dirpath, dirnames, filenames in os.walk(ROOT):
    dirnames[:] = [d for d in dirnames if d not in skip_dirs]
    for fn in filenames:
        if fn in skip_files or fn.endswith(".pyc"):
            continue
        full = os.path.join(dirpath, fn)
        rel = os.path.relpath(full, ROOT).replace("\\", "/")
        if keep(rel):
            files.append((full, rel))

files.sort(key=lambda x: x[1])
with tarfile.open(tgz, "w:gz") as tar:
    for full, rel in files:
        info = tar.gettarinfo(full, arcname="package/" + rel)
        info.uid = info.gid = 0
        info.uname = info.gname = "root"
        info.mtime = 1764547200
        info.mode = 0o644
        with open(full, "rb") as fh:
            tar.addfile(info, fh)

size = os.path.getsize(tgz)
digest = hashlib.sha256(open(tgz, "rb").read()).hexdigest()[:16]
print(tgz)
print(f"files={len(files)} size={size/1024:.1f} KB sha256={digest}")
print("--- contents ---")
for _, rel in files:
    print("  package/" + rel)