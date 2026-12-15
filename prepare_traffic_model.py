"""Build the RTX 4060-optimised traffic-light detector once before running RoadGuard."""
from __future__ import annotations

import shutil
from pathlib import Path

import torch
from ultralytics import YOLO

ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "models" / "traffic_yolo11s_960_fp16.engine"


def require_tensorrt() -> str:
    """Return the TensorRT version, or stop before exporting an ONNX file."""
    try:
        import tensorrt as trt
    except ModuleNotFoundError as error:
        raise SystemExit(
            "TensorRT Python 套件尚未安裝，因此無法建立 .engine 檔案。\n"
            "請在 roadguard 環境執行：\n"
            "  python -m pip install --upgrade tensorrt-cu12\n"
            "安裝完成後先驗證：\n"
            "  python -c \"import tensorrt as trt; print(trt.__version__)\"\n"
            "然後重新執行：\n"
            "  python prepare_traffic_model.py"
        ) from error
    return trt.__version__


def require_modelopt() -> str:
    """Return the ModelOpt version needed by TensorRT 11 FP16 exports."""
    try:
        import modelopt.onnx  # noqa: F401 - importing the ONNX extra validates it is present
        from importlib.metadata import version
    except ModuleNotFoundError as error:
        torch_version = torch.__version__.split("+", maxsplit=1)[0]
        raise SystemExit(
            "TensorRT 11 的 FP16 匯出需要 NVIDIA ModelOpt，但目前尚未安裝。\n"
            "請改安裝 TensorRT 10.x（可避開 ModelOpt 與目前 PyTorch 的版本衝突）：\n"
            "  python -m pip install --upgrade --force-reinstall \"tensorrt-cu12==10.16.1.11\"\n"
            f"目前的 PyTorch 版本為 {torch_version}；請勿另外安裝 torch 或 torchvision。\n"
            "安裝完成後重新執行：\n"
            "  python prepare_traffic_model.py"
        ) from error
    return version("nvidia-modelopt")


def main() -> None:
    if not torch.cuda.is_available():
        raise SystemExit("CUDA GPU was not detected. Check the NVIDIA driver and Conda environment.")
    print(f"Using GPU: {torch.cuda.get_device_name(0)}")
    if OUTPUT.exists():
        print(f"TensorRT engine already exists: {OUTPUT}")
        return

    # Check before Ultralytics exports ONNX, so a missing dependency does not
    # leave users with a long exporter traceback and an unnecessary ONNX file.
    trt_version = require_tensorrt()
    print(f"Using TensorRT: {trt_version}")
    if int(trt_version.split(".", maxsplit=1)[0]) >= 11:
        print(f"Using NVIDIA ModelOpt: {require_modelopt()}")
    else:
        print("TensorRT 10.x detected: using its native FP16 builder path (no ModelOpt required).")
    OUTPUT.parent.mkdir(exist_ok=True)
    model = YOLO("yolo11s.pt")
    # Fixed 960 input avoids TensorRT dynamic-shape overhead and helps small, distant lights.
    exported = Path(model.export(format="engine", imgsz=960, half=True, dynamic=False,
                                 workspace=2, device=0))
    shutil.move(str(exported), OUTPUT)
    print(f"Created FP16 TensorRT engine: {OUTPUT}")


if __name__ == "__main__":
    main()
