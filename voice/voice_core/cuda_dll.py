# pip로 받은 NVIDIA cuBLAS/cuDNN DLL 폴더를 ctranslate2 import 전에 등록한다.
import os
import importlib.util
import pathlib

_done = False


def register():
    global _done
    if _done:
        return []
    added = []
    for pkg in ("nvidia.cublas", "nvidia.cudnn", "nvidia.cuda_nvrtc"):
        try:
            spec = importlib.util.find_spec(pkg)
        except (ImportError, ValueError):
            spec = None
        if spec and spec.submodule_search_locations:
            d = pathlib.Path(list(spec.submodule_search_locations)[0]) / "bin"
            if d.is_dir():
                os.add_dll_directory(str(d))
                os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")
                added.append(str(d))
    _done = True
    return added
