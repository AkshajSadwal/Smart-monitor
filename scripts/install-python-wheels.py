"""Build-time unpacking of checksum-verified wheels for the isolated Windows runtime."""

import json
import re
import sys
from importlib.metadata import distributions
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

lock = json.load(sys.stdin)
destination = Path(sys.argv[1])
packages = destination / "packages"
packages.mkdir(exist_ok=True)
assert ".".join(map(str, sys.version_info[:3])) == lock["python"]["version"]
assert (destination / "LICENSE.txt").is_file(), "Python license missing"

for wheel in sys.argv[2:]:
    with ZipFile(wheel) as archive:
        for item in archive.infolist():
            if item.is_dir():
                continue
            path = PurePosixPath(item.filename)
            if path.is_absolute() or ".." in path.parts or any(":" in part or "\\" in part for part in path.parts):
                raise ValueError("Invalid wheel path")
            if path.parts[0].endswith(".data"):
                if path.parts[1] == "scripts":
                    continue  # The runtime invokes the worker directly.
                if path.parts[1] not in {"purelib", "platlib"}:
                    raise ValueError("Unsupported wheel layout")
                path = PurePosixPath(*path.parts[2:])
            target = packages.joinpath(*path.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as output:
                output.write(archive.read(item))

def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()

expected = {canonical(wheel["name"]): wheel["version"] for wheel in lock["wheels"]}
installed = list(distributions(path=[str(packages)]))
assert {canonical(dist.metadata["Name"]): dist.version for dist in installed} == expected
for dist in installed:
    files = dist.files or ()
    assert any(p.name.lower().startswith(("license", "licence", "copying", "notice"))
               and dist.locate_file(p).is_file() for p in files), f"Missing license for {dist.metadata['Name']}"

# Check both the production HTTP backend and any native extensions shipped by the wheels.
import _cffi_backend
import certifi
import curl_cffi
import httpx
import twscrape
assert Path(certifi.where()).is_file()
