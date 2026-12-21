"""Build the Node-API host against scoop.v8's public V8 headers and static libuv."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[1]
DEPS = ROOT / "target/deps"
SRC = ROOT / "addons"
V8 = "14.6.202.34"  # scoop.v8 0.1.3
UV = "1.51.0"


def unpack(name, url, digest, offline, headers_only=False):
    archive = DEPS / (name + ".tar.gz")
    if not archive.exists():
        if offline:
            raise SystemExit(f"Missing offline build input: {archive}")
        partial = archive.with_suffix(".part")
        subprocess.run(["curl", "-fsSL", "--retry", "4", "-o", partial, url], check=True)
        partial.replace(archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise SystemExit(f"SHA-256 mismatch: {archive}")
    directory = DEPS / name
    if not directory.exists():
        prefix = name + ("/include/" if headers_only else "/")
        with tempfile.TemporaryDirectory(dir=DEPS) as folder, tarfile.open(archive) as tar:
            for item in tar:
                if item.isfile() and item.name.startswith(prefix):
                    if ".." in Path(item.name).parts:
                        raise SystemExit(f"Invalid archive path: {item.name}")
                    output = Path(folder) / item.name
                    output.parent.mkdir(parents=True, exist_ok=True)
                    with tar.extractfile(item) as source, output.open("wb") as dest:
                        shutil.copyfileobj(source, dest)
            (Path(folder) / name).rename(directory)
    return directory


def sdk(target, offline):
    flags = (SRC / "v8" / (target + ".rsp")).read_text().split()
    if "SCOOP_V8_SDK" in os.environ:
        engine = Path(os.environ["SCOOP_V8_SDK"]).resolve()
        if sorted((engine / "defines.rsp").read_text().split()) != sorted(flags):
            raise SystemExit(f"V8 ABI mismatch for {target}")
    else:
        engine = unpack(f"v8-{V8}", f"https://codeload.github.com/v8/v8/tar.gz/refs/tags/{V8}",
                        "b7ebbadb4018d15c24de9813ba5ef82c23e8d3a1592b05ae20ce2fda8247e4ca",
                        offline, headers_only=True)
    include = engine / "include"
    version = re.findall(r"^#define V8_(?:MAJOR_VERSION|MINOR_VERSION|BUILD_NUMBER|PATCH_LEVEL) +(\d+)",
                         (include / "v8-version.h").read_text(), re.M)
    if ".".join(version) != V8:
        raise SystemExit(f"Expected V8 {V8} headers in {include}")
    return ["-isystem", include, *flags]


def retain_uv(library, dest, mac):
    # Only addons reference most of this ABI. Retain public functions through
    # archive selection and dead stripping, without exporting private uv__*.
    nm = ["nm", "-gU"] if mac else ["nm", "-g", "--defined-only"]
    output = subprocess.check_output([*nm, library], text=True)
    symbols = sorted(set(re.findall(r" T (_?uv_[a-z]\w*)$", output, re.M)))
    if not symbols:
        raise SystemExit("Missing public libuv symbols")
    dest.write_text("".join(f'extern char symbol{i} asm("{s}");\n' for i, s in enumerate(symbols))
                    + "__attribute__((used, retain)) static void* const uv_entries[] = {\n"
                    + "".join(f"  &symbol{i},\n" for i in range(len(symbols))) + "};\n")


def build(target, offline):
    if "windows" in target:
        return []
    mac = target.endswith("darwin")
    dest = ROOT / "native" / target / "libgelato_addons.a"
    dest.parent.mkdir(parents=True, exist_ok=True)
    DEPS.mkdir(exist_ok=True, parents=True)
    uv = unpack(f"libuv-v{UV}", f"https://dist.libuv.org/dist/v{UV}/libuv-v{UV}.tar.gz",
                "5f0557b90b1106de71951a3c3931de5e0430d78da1d9a10287ebc7a3f78ef8eb", offline)
    uv_build = DEPS / "uv"
    flags = sdk(target, offline)
    cmake = ["cmake", "-S", uv, "-B", uv_build, "-DCMAKE_BUILD_TYPE=Release",
             "-DCMAKE_POSITION_INDEPENDENT_CODE=ON", "-DLIBUV_BUILD_TESTS=OFF", "-DLIBUV_BUILD_BENCH=OFF"]
    if mac:
        cmake.append("-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0")
    subprocess.run(cmake, check=True)
    subprocess.run(["cmake", "--build", uv_build, "--target", "uv_a", "--parallel", "6"], check=True)
    lib = uv_build / "libuv.a"
    compiler = ["xcrun", "clang++", "-mmacosx-version-min=12.0"] if mac else ["clang++-22"]
    with tempfile.TemporaryDirectory(dir=DEPS) as folder:
        tmp = Path(folder)
        exports = tmp / "exports.h"
        retain_uv(lib, exports, mac)

        def compile_one(source):
            obj = tmp / (source.name + ".o")
            keep = ["-include", exports] if source.name == "loader.cpp" else []
            subprocess.run([*compiler, "-std=c++20", "-O2", "-DNDEBUG", "-fPIC", "-fno-exceptions",
                            "-fno-rtti", "-Wno-deprecated-declarations", *flags, "-I", uv / "include",
                            "-include", SRC / "binding.h", *keep, "-c", source, "-o", obj], check=True)
            return obj

        sources = [*sorted(SRC.glob("*.cpp")), SRC / "vendor/js_native_api_v8.cc"]
        with ThreadPoolExecutor(max_workers=4) as pool:
            objects = list(pool.map(compile_one, sources))
        archive = tmp / dest.name
        if mac:
            subprocess.run(["libtool", "-static", "-o", archive, *objects, lib], check=True)
        else:
            subprocess.run(["ar", "x", lib], check=True, cwd=tmp)
            subprocess.run(["ar", "rcs", archive, *sorted(tmp.glob("*.o"))], check=True)
        shutil.move(archive, dest)
    print(dest)
    return [(SRC / "vendor/LICENSE", "Node.js v24.14.0 Node-API"),
            (uv / "LICENSE", f"libuv {UV}"), (uv / "LICENSE-extra", f"libuv {UV} third parties")]
