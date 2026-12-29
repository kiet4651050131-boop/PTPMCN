import base64
import binascii
import concurrent.futures
import hmac
import io
import json
import math
import os
import re
import sqlite3
import threading
import time
import warnings
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal, Protocol

import numpy as np
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import Depends, FastAPI, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from PIL import Image, UnidentifiedImageError
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent
REPO_ROOT = ROOT.parent
load_dotenv(REPO_ROOT / ".env")
MAX_FRAME_BYTES = int(os.getenv("FACE_SERVICE_MAX_FRAME_BYTES", "307200"))
MAX_REQUEST_BYTES = int(os.getenv("FACE_SERVICE_MAX_REQUEST_BYTES", "2097152"))
MAX_IMAGE_DIMENSION = int(os.getenv("FACE_SERVICE_MAX_IMAGE_DIMENSION", "1920"))
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION
MIN_FACE_SIZE = int(os.getenv("FACE_SERVICE_MIN_FACE_SIZE", "80"))
MIN_DETECTION_SCORE = float(os.getenv("FACE_SERVICE_MIN_DETECTION_SCORE", "0.60"))
MATCH_THRESHOLD = float(os.getenv("FACE_SERVICE_MATCH_THRESHOLD", "0.60"))
DUPLICATE_THRESHOLD = float(os.getenv("FACE_SERVICE_DUPLICATE_THRESHOLD", "0.60"))
# Tự cập nhật khuôn mặt không cần HR mở quyền: mẫu mới phải khớp chính mẫu cũ của chính nhân viên
# (ngưỡng thấp hơn chút so với chấm công để tha thứ đổi kiểu tóc, đeo kính; ngước lạ vẫn bị chặn).
SELF_REENROLL_THRESHOLD = float(os.getenv("FACE_SERVICE_SELF_REENROLL_THRESHOLD", "0.55"))
FRAME_CONSISTENCY_THRESHOLD = float(os.getenv("FACE_SERVICE_FRAME_CONSISTENCY_THRESHOLD", "0.75"))
# Tab HRM (1:1, đã đăng nhập) chạy xuyên suốt: không khóa tài khoản khi quét thất bại.
# Webcam laptop dễ báo mờ/lệch; lỗi chỉ được báo rõ để người dùng chỉnh lại, anti-spoofing vẫn chặn ảnh in.
VERIFY_FAILURE_LIMIT = int(os.getenv("FACE_SERVICE_VERIFY_FAILURE_LIMIT", "5"))
VERIFY_FAILURE_WINDOW_SECONDS = int(os.getenv("FACE_SERVICE_VERIFY_FAILURE_WINDOW_SECONDS", "600"))
FRAME_COUNT = 3
REVIEW_EXPIRY_DAYS = int(os.getenv("FACE_SERVICE_REVIEW_EXPIRY_DAYS", "7"))
AUTO_APPROVE = os.getenv("FACE_SERVICE_AUTO_APPROVE", "0") == "1"
LIVENESS_MODEL_NAME = os.getenv("FACE_SERVICE_LIVENESS_MODEL", "minifasnet_v2.onnx")
LIVENESS_THRESHOLD = float(os.getenv("FACE_SERVICE_LIVENESS_THRESHOLD", "0.75"))
LIVENESS_CROP_SCALE = float(os.getenv("FACE_SERVICE_LIVENESS_CROP_SCALE", "2.7"))
MIN_SHARPNESS = float(os.getenv("FACE_SERVICE_MIN_SHARPNESS", "100.0"))
MIN_BRIGHTNESS = float(os.getenv("FACE_SERVICE_MIN_BRIGHTNESS", "40.0"))
MAX_BRIGHTNESS = float(os.getenv("FACE_SERVICE_MAX_BRIGHTNESS", "220.0"))
MAX_YAW_RATIO = float(os.getenv("FACE_SERVICE_MAX_YAW_RATIO", "0.45"))
MAX_ROLL_DEGREES = float(os.getenv("FACE_SERVICE_MAX_ROLL_DEGREES", "20.0"))
IDENTIFY_THRESHOLD = float(os.getenv("FACE_SERVICE_IDENTIFY_THRESHOLD", "0.65"))
IDENTIFY_MARGIN = float(os.getenv("FACE_SERVICE_IDENTIFY_MARGIN", "0.06"))
# Kiosk cửa (1:N, không đăng nhập): phanh mềm chống ảnh in / dò mặt — nới ngưỡng,
# rút cửa sổ xuống 2 phút; ảnh mờ/khung trống vẫn bị bỏ qua (ignored), không tính vào phanh.
IDENTIFY_FAILURE_LIMIT = int(os.getenv("FACE_SERVICE_IDENTIFY_FAILURE_LIMIT", "90"))
IDENTIFY_FAILURE_WINDOW_SECONDS = int(os.getenv("FACE_SERVICE_IDENTIFY_FAILURE_WINDOW_SECONDS", "120"))
# Kiosk chỉ hỏi "có ai trong khung không": dùng ngưỡng thấp hơn để vẫn kích hoạt quét khi ảnh mờ/tối
# (lúc đó bước xác minh sẽ báo rõ lý do thay vì kiosk im lặng mãi).
PRESENCE_MIN_DETECTION_SCORE = float(os.getenv("FACE_SERVICE_PRESENCE_MIN_DETECTION_SCORE", "0.45"))

def _configured_path(name: str, default: Path) -> Path:
    value = Path(os.getenv(name, str(default)))
    return value if value.is_absolute() else REPO_ROOT / value


DATA_DIR = _configured_path("FACE_SERVICE_DATA_DIR", REPO_ROOT / "data")
DB_PATH = _configured_path("FACE_SERVICE_DB_FILE", DATA_DIR / "face.db")
MODEL_ROOT = _configured_path("FACE_SERVICE_MODEL_ROOT", REPO_ROOT / "face-service")
MODEL_NAME = os.getenv("FACE_SERVICE_MODEL_NAME", "buffalo_l")
# Kich thuoc dau vao bo phat hien khuon mat: 480 nhanh hon ro ret so voi 640 tren CPU ma van bat chuan mat webcam.
DET_SIZE = int(os.getenv("FACE_SERVICE_DET_SIZE", "480"))
if DET_SIZE < 160 or DET_SIZE > 1280:
    raise RuntimeError("FACE_SERVICE_DET_SIZE must be between 160 and 1280")

_ANALYZE_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="face-analyze")

for name, value in (
    ("FACE_SERVICE_MAX_FRAME_BYTES", MAX_FRAME_BYTES),
    ("FACE_SERVICE_MAX_REQUEST_BYTES", MAX_REQUEST_BYTES),
    ("FACE_SERVICE_MAX_IMAGE_DIMENSION", MAX_IMAGE_DIMENSION),
    ("FACE_SERVICE_MIN_FACE_SIZE", MIN_FACE_SIZE),
    ("FACE_SERVICE_VERIFY_FAILURE_LIMIT", VERIFY_FAILURE_LIMIT),
    ("FACE_SERVICE_VERIFY_FAILURE_WINDOW_SECONDS", VERIFY_FAILURE_WINDOW_SECONDS),
    ("FACE_SERVICE_REVIEW_EXPIRY_DAYS", REVIEW_EXPIRY_DAYS),
):
    if value < 1:
        raise RuntimeError(f"{name} must be a positive integer")
if not 0.0 < MATCH_THRESHOLD <= 1.0 or not 0.0 < DUPLICATE_THRESHOLD <= 1.0:
    raise RuntimeError("Face service match and duplicate thresholds must be between 0 and 1")
if not 0.0 < SELF_REENROLL_THRESHOLD <= 1.0:
    raise RuntimeError("FACE_SERVICE_SELF_REENROLL_THRESHOLD must be between 0 and 1")
if not 0.0 < FRAME_CONSISTENCY_THRESHOLD <= 1.0:
    raise RuntimeError("Face service similarity thresholds must be between 0 and 1")
if not 0.0 < MIN_DETECTION_SCORE <= 1.0:
    raise RuntimeError("FACE_SERVICE_MIN_DETECTION_SCORE must be between 0 and 1")
if not 0.0 < PRESENCE_MIN_DETECTION_SCORE <= 1.0:
    raise RuntimeError("FACE_SERVICE_PRESENCE_MIN_DETECTION_SCORE must be between 0 and 1")
if not 0.0 < LIVENESS_THRESHOLD <= 1.0:
    raise RuntimeError("FACE_SERVICE_LIVENESS_THRESHOLD must be between 0 and 1")
if LIVENESS_CROP_SCALE < 1.0:
    raise RuntimeError("FACE_SERVICE_LIVENESS_CROP_SCALE must be >= 1")
if MIN_SHARPNESS < 0 or MIN_BRIGHTNESS < 0 or MAX_BRIGHTNESS > 255 or MIN_BRIGHTNESS >= MAX_BRIGHTNESS:
    raise RuntimeError("Invalid face quality configuration")
if MAX_YAW_RATIO <= 0 or MAX_ROLL_DEGREES <= 0:
    raise RuntimeError("Invalid face pose configuration")
if not 0.0 < IDENTIFY_THRESHOLD <= 1.0 or not 0.0 <= IDENTIFY_MARGIN < 1.0:
    raise RuntimeError("Invalid identify threshold or margin configuration")
if IDENTIFY_FAILURE_LIMIT < 1 or IDENTIFY_FAILURE_WINDOW_SECONDS < 1:
    raise RuntimeError("Identify failure limit and window must be positive integers")


@dataclass(frozen=True)
class FaceSample:
    embedding: np.ndarray
    bbox: np.ndarray
    landmarks: np.ndarray | None = None


class FaceEngine(Protocol):
    def analyze(self, image: np.ndarray) -> list[FaceSample]: ...


class CaptureGuard(Protocol):
    def check(self, image: np.ndarray, sample: FaceSample) -> None: ...


class ModelUnavailable(RuntimeError):
    pass


class CaptureRejected(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class DuplicateFaceConflict(RuntimeError):
    def __init__(self, message: str = "Face template matches another account", conflict_employee_id: int | None = None):
        super().__init__(message)
        self.conflict_employee_id = conflict_employee_id


class EnrollmentConflict(RuntimeError):
    pass


class ProfileOwnerMismatch(RuntimeError):
    pass


class RequestTooLarge(Exception):
    pass


class RequestSizeLimitMiddleware:
    def __init__(self, app: ASGIApp, limit_bytes: int):
        self.app = app
        self.limit_bytes = limit_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = dict(scope.get("headers", []))
        content_length = headers.get(b"content-length")
        if content_length:
            try:
                declared_size = int(content_length)
            except ValueError:
                await self._reject(send, 400, "INVALID_REQUEST")
                return
            if declared_size < 0:
                await self._reject(send, 400, "INVALID_REQUEST")
                return
            if declared_size > self.limit_bytes:
                await self._reject(send, 413, "REQUEST_TOO_LARGE")
                return

        received_size = 0

        async def limited_receive() -> Message:
            nonlocal received_size
            message = await receive()
            if message["type"] == "http.request":
                received_size += len(message.get("body", b""))
                if received_size > self.limit_bytes:
                    raise RequestTooLarge()
            return message

        try:
            await self.app(scope, limited_receive, send)
        except RequestTooLarge:
            await self._reject(send, 413, "REQUEST_TOO_LARGE")

    @staticmethod
    async def _reject(send: Send, status_code: int, code: str):
        body = json.dumps({"detail": {"code": code}}).encode("utf-8")
        await send({
            "type": "http.response.start",
            "status": status_code,
            "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
        })
        await send({"type": "http.response.body", "body": body})


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EnrollRequest(StrictModel):
    employee_id: int = Field(gt=0)
    user_id: int = Field(gt=0)
    frames: list[str] = Field(min_length=1, max_length=FRAME_COUNT)
    consent: StrictBool
    enrolled_by: str = Field(min_length=1, max_length=254)
    auto_approve: StrictBool = False
    self_reenroll: StrictBool = False


class VerifyRequest(StrictModel):
    employee_id: int = Field(gt=0)
    user_id: int = Field(gt=0)
    frames: list[str] = Field(min_length=FRAME_COUNT, max_length=FRAME_COUNT)


class IdentifyRequest(StrictModel):
    frames: list[str] = Field(min_length=FRAME_COUNT, max_length=FRAME_COUNT)
    client_key: str = Field(min_length=1, max_length=128)


class PresenceRequest(StrictModel):
    frame: str = Field(min_length=1)


class DecisionRequest(StrictModel):
    status: Literal["approved", "rejected"]
    decided_by: str = Field(min_length=1, max_length=254)
    decided_role: Literal["hr", "admin"]
    reason: str = Field(default="", max_length=1000)


def _encryption_key() -> bytes:
    value = os.getenv("FACE_SERVICE_ENCRYPTION_KEY", "")
    try:
        key = bytes.fromhex(value)
    except ValueError as exc:
        raise RuntimeError("FACE_SERVICE_ENCRYPTION_KEY must be 64 hexadecimal characters") from exc
    if len(key) != 32:
        raise RuntimeError("FACE_SERVICE_ENCRYPTION_KEY must be 64 hexadecimal characters")
    return key


def _internal_token() -> str:
    token = os.getenv("INTERNAL_SERVICE_TOKEN", "")
    if len(token.encode("utf-8")) < 32:
        raise RuntimeError("INTERNAL_SERVICE_TOKEN must contain at least 32 bytes")
    return token


def _load_local_engine() -> FaceEngine:
    model_dir = MODEL_ROOT / "models" / MODEL_NAME
    if not model_dir.is_dir() or not any(model_dir.glob("*.onnx")):
        raise ModelUnavailable(f"InsightFace ONNX model pack is missing from {model_dir}")
    try:
        from insightface.app import FaceAnalysis
    except ImportError as exc:
        raise ModelUnavailable("InsightFace runtime is not installed") from exc

    analysis = FaceAnalysis(
        name=MODEL_NAME,
        root=str(MODEL_ROOT),
        allowed_modules=["detection", "recognition"],
        providers=["CPUExecutionProvider"],
    )
    tasks = {getattr(model, "taskname", "") for model in analysis.models.values()}
    if "detection" not in tasks or "recognition" not in tasks:
        raise ModelUnavailable("Model pack must include ONNX detection and recognition models")
    analysis.prepare(ctx_id=-1, det_size=(DET_SIZE, DET_SIZE))

    class InsightFaceEngine:
        def analyze(self, image: np.ndarray) -> list[FaceSample]:
            faces = analysis.get(image)
            result = []
            for face in faces:
                if float(getattr(face, "det_score", 0.0)) < MIN_DETECTION_SCORE:
                    continue
                bbox = np.asarray(getattr(face, "bbox", []), dtype=np.float32)
                if bbox.shape != (4,) or min(bbox[2] - bbox[0], bbox[3] - bbox[1]) < MIN_FACE_SIZE:
                    continue
                embedding = np.asarray(getattr(face, "embedding", []), dtype=np.float32).reshape(-1)
                if embedding.size != 512 or not np.isfinite(embedding).all():
                    continue
                norm = float(np.linalg.norm(embedding))
                if norm <= 1e-8:
                    continue
                landmarks = np.asarray(getattr(face, "kps", []), dtype=np.float32)
                if landmarks.shape != (5, 2) or not np.isfinite(landmarks).all():
                    landmarks = None
                result.append(FaceSample(embedding / norm, bbox, landmarks))
            return result

        def detect(self, image: np.ndarray) -> int:
            """Chỉ chạy bộ phát hiện khuôn mặt (không trích embedding) để kiosk tự biết có người trong khung."""
            det_model = getattr(analysis, "det_model", None)
            if det_model is None:
                return len(self.analyze(image))
            bboxes, _ = det_model.detect(image, max_num=0, metric="default")
            if bboxes is None or len(bboxes) == 0:
                return 0
            count = 0
            for row in bboxes:
                if float(row[4]) < PRESENCE_MIN_DETECTION_SCORE:
                    continue
                if min(float(row[2]) - float(row[0]), float(row[3]) - float(row[1])) < MIN_FACE_SIZE:
                    continue
                count += 1
            return count

        def guide(self, image: np.ndarray) -> dict:
            """Trả về hướng dẫn tư thế thờI gian thực kiểu eKYC (không trích embedding)."""
            import cv2

            height, width = image.shape[:2]
            if height < 1 or width < 1:
                return {"face": False, "count": 0, "ready": False, "hint_code": "NO_FACE", "hint": "Đưa khuôn mặt vào trong khung tròn"}
            det_model = getattr(analysis, "det_model", None)
            if det_model is None:
                count = len(self.analyze(image))
                return {"face": count > 0, "count": count, "ready": False, "hint_code": "OK" if count else "NO_FACE",
                        "hint": "Giữ thẳng mặt, mắt nhìn vào màn hình" if count else "Đưa khuôn mặt vào trong khung tròn"}
            bboxes, kpss = det_model.detect(image, max_num=0, metric="default")
            rows = []
            if bboxes is not None and len(bboxes):
                for idx, row in enumerate(bboxes):
                    if float(row[4]) >= PRESENCE_MIN_DETECTION_SCORE:
                        rows.append((row, kpss[idx] if kpss is not None and idx < len(kpss) else None))
            if not rows:
                return {"face": False, "count": 0, "ready": False, "hint_code": "NO_FACE", "hint": "Đưa khuôn mặt vào trong khung tròn"}
            if len(rows) > 1:
                return {"face": True, "count": len(rows), "ready": False, "hint_code": "MULTIPLE_FACES",
                        "hint": "Chỉ để một khuôn mặt trong khung hình"}

            row, kps = rows[0]
            x1, y1, x2, y2 = float(row[0]), float(row[1]), float(row[2]), float(row[3])
            cx = (x1 + x2) / 2.0 / width
            cy = (y1 + y2) / 2.0 / height
            face_w = max(1.0, x2 - x1)
            face_h = max(1.0, y2 - y1)
            min_side = min(face_w, face_h)
            size_ratio = min_side / max(1, min(width, height))
            base = {"face": True, "count": 1, "cx": round(cx, 3), "cy": round(cy, 3), "size_ratio": round(size_ratio, 3)}

            if min_side < max(40.0, MIN_FACE_SIZE * 0.7):
                return {**base, "ready": False, "hint_code": "TOO_FAR", "hint": "Lại gần camera hơn một chút để mặt rõ hơn"}
            if size_ratio > 0.85:
                return {**base, "ready": False, "hint_code": "TOO_CLOSE", "hint": "Lùi xa camera một chút cho vừa khung"}
            if abs(cx - 0.5) > 0.20 or abs(cy - 0.46) > 0.22:
                return {**base, "ready": False, "hint_code": "OFF_CENTER", "hint": "Di chuyển khuôn mặt vào giữa khung tròn"}

            bx1, by1 = max(0, int(x1)), max(0, int(y1))
            bx2, by2 = min(width, int(x2)), min(height, int(y2))
            if bx2 > bx1 and by2 > by1:
                crop = cv2.cvtColor(image[by1:by2, bx1:bx2], cv2.COLOR_BGR2GRAY)
                brightness = float(crop.mean())
                if brightness < MIN_BRIGHTNESS:
                    return {**base, "ready": False, "hint_code": "TOO_DARK", "hint": "Khuôn mặt đang thiếu sáng — hướng mặt về chỗ sáng hơn"}
                if brightness > MAX_BRIGHTNESS:
                    return {**base, "ready": False, "hint_code": "TOO_BRIGHT", "hint": "Ánh sáng quá gắt — tránh đèn/nắng chiếu thẳng vào mặt"}

            if kps is not None and len(kps) >= 3:
                left_eye, right_eye, nose = kps[0], kps[1], kps[2]
                eye_span = float(np.linalg.norm(right_eye - left_eye))
                if eye_span < 1e-3:
                    return {**base, "ready": False, "hint_code": "LOOK_STRAIGHT", "hint": "Mắt nhìn thẳng vào màn hình"}
                eye_center = (left_eye + right_eye) / 2.0
                yaw_ratio = abs(float(nose[0]) - float(eye_center[0])) / eye_span
                roll = abs(math.degrees(math.atan2(
                    float(right_eye[1]) - float(left_eye[1]),
                    float(right_eye[0]) - float(left_eye[0]),
                )))
                if yaw_ratio > MAX_YAW_RATIO:
                    return {**base, "ready": False, "hint_code": "LOOK_STRAIGHT", "hint": "Thẳng mặt, mắt nhìn thẳng vào màn hình"}
                if roll > MAX_ROLL_DEGREES:
                    return {**base, "ready": False, "hint_code": "TILT", "hint": "Giữ đầu thẳng, không nghiêng trái hay phải"}

            return {**base, "ready": True, "hint_code": "OK", "hint": "Tốt! Giữ thẳng mặt, mắt nhìn vào màn hình"}

    return InsightFaceEngine()


def _load_local_guard() -> CaptureGuard:
    model_path = MODEL_ROOT / "models" / LIVENESS_MODEL_NAME
    if not model_path.is_file():
        raise ModelUnavailable(f"Anti-spoofing ONNX model is missing from {model_path}")
    try:
        import cv2
        import onnxruntime as ort
    except ImportError as exc:
        raise ModelUnavailable("Anti-spoofing runtime is not installed") from exc
    try:
        session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
        input_name = session.get_inputs()[0].name
    except Exception as exc:
        raise ModelUnavailable("Anti-spoofing model could not be loaded") from exc

    class LocalCaptureGuard:
        def check(self, image: np.ndarray, sample: FaceSample) -> None:
            quality_reject = self._check_quality(image, sample)
            if quality_reject:
                raise CaptureRejected(quality_reject)
            score = self._liveness_score(image, sample.bbox)
            if score < LIVENESS_THRESHOLD:
                raise CaptureRejected("LIVENESS_CHECK_FAILED")

        @staticmethod
        def _check_quality(image: np.ndarray, sample: FaceSample) -> str | None:
            bbox = sample.bbox
            x1, y1, x2, y2 = (
                max(0, int(bbox[0])), max(0, int(bbox[1])),
                min(image.shape[1], int(bbox[2])), min(image.shape[0], int(bbox[3])),
            )
            if x2 - x1 < MIN_FACE_SIZE or y2 - y1 < MIN_FACE_SIZE:
                return "CAPTURE_QUALITY_FAILED"
            face_crop = image[y1:y2, x1:x2]
            gray = cv2.cvtColor(face_crop, cv2.COLOR_BGR2GRAY)
            if float(cv2.Laplacian(gray, cv2.CV_64F).var()) < MIN_SHARPNESS:
                return "CAPTURE_QUALITY_FAILED"
            brightness = float(cv2.cvtColor(face_crop, cv2.COLOR_BGR2GRAY).mean())
            if brightness < MIN_BRIGHTNESS or brightness > MAX_BRIGHTNESS:
                return "CAPTURE_QUALITY_FAILED"
            kps = sample.landmarks
            if kps is not None:
                left_eye, right_eye, nose = kps[0], kps[1], kps[2]
                eye_span = float(np.linalg.norm(right_eye - left_eye))
                if eye_span < 1e-3:
                    return "CAPTURE_QUALITY_FAILED"
                eye_center = (left_eye + right_eye) / 2.0
                yaw_ratio = abs(float(nose[0]) - float(eye_center[0])) / eye_span
                roll = abs(math.degrees(math.atan2(
                    float(right_eye[1]) - float(left_eye[1]),
                    float(right_eye[0]) - float(left_eye[0]),
                )))
                if yaw_ratio > MAX_YAW_RATIO or roll > MAX_ROLL_DEGREES:
                    return "CAPTURE_QUALITY_FAILED"
            return None

        def _liveness_score(self, image: np.ndarray, bbox: np.ndarray) -> float:
            center_x = float(bbox[0] + bbox[2]) / 2.0
            center_y = float(bbox[1] + bbox[3]) / 2.0
            half = LIVENESS_CROP_SCALE * max(float(bbox[2] - bbox[0]), float(bbox[3] - bbox[1])) / 2.0
            height, width = image.shape[:2]
            x1 = max(0, int(round(center_x - half)))
            y1 = max(0, int(round(center_y - half)))
            x2 = min(width, int(round(center_x + half)))
            y2 = min(height, int(round(center_y + half)))
            if x2 - x1 < 1 or y2 - y1 < 1:
                return -1.0
            crop = cv2.resize(image[y1:y2, x1:x2], (80, 80), interpolation=cv2.INTER_LINEAR)
            # MiniFASNetV2 (2.7_80x80) takes raw 0-255 BGR NCHW and outputs
            # softmax [spoof, live, spoof]; class 1 is the live probability.
            tensor = np.transpose(crop.astype(np.float32), (2, 0, 1))[None, ...]
            raw = session.run(None, {input_name: tensor})[0].reshape(-1)
            if raw.size != 3 or not np.isfinite(raw).all():
                return -1.0
            shifted = np.exp(raw - raw.max())
            probs = shifted / shifted.sum()
            return float(probs[1])

    return LocalCaptureGuard()


def _decode_frame(value: str) -> tuple[np.ndarray, bytes]:
    match = re.fullmatch(r"data:image/jpeg;base64,([A-Za-z0-9+/]+={0,2})", value)
    if not match:
        raise ValueError("Invalid frame")
    try:
        encoded = base64.b64decode(match.group(1), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid frame") from exc
    if len(encoded) < 100 or len(encoded) > MAX_FRAME_BYTES or not encoded.startswith(b"\xff\xd8"):
        raise ValueError("Invalid frame")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(encoded)) as image:
                if image.format != "JPEG" or image.width < MIN_FACE_SIZE or image.height < MIN_FACE_SIZE:
                    raise ValueError("Invalid frame")
                if image.width > MAX_IMAGE_DIMENSION or image.height > MAX_IMAGE_DIMENSION:
                    raise ValueError("Invalid frame")
                image.load()
                rgb = np.asarray(image.convert("RGB"), dtype=np.uint8)
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ValueError("Invalid frame") from exc
    return rgb[:, :, ::-1].copy(), encoded


def _cosine(left: np.ndarray, right: np.ndarray) -> float:
    left_norm = float(np.linalg.norm(left))
    right_norm = float(np.linalg.norm(right))
    if left_norm <= 1e-8 or right_norm <= 1e-8:
        return -1.0
    return float(np.dot(left, right) / (left_norm * right_norm))


def _template_centroid(embeddings: list[np.ndarray]) -> np.ndarray:
    vectors = [np.asarray(embedding, dtype=np.float32).reshape(-1) for embedding in embeddings]
    if not vectors or any(vector.size != 512 or not np.isfinite(vector).all() for vector in vectors):
        raise ValueError("Invalid server-generated template")
    center = np.mean(np.stack(vectors), axis=0)
    norm = float(np.linalg.norm(center))
    if norm <= 1e-8:
        raise ValueError("Invalid server-generated template")
    return center / norm


def _consistent_person(embeddings: list[np.ndarray]) -> bool:
    for left_index, left in enumerate(embeddings):
        for right in embeddings[left_index + 1:]:
            if _cosine(left, right) < FRAME_CONSISTENCY_THRESHOLD:
                return False
    return True


class FaceStore:
    def __init__(self, path: Path, key: bytes):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.aes = AESGCM(key)
        self.lock = threading.Lock()
        self._last_gallery_cleanup = 0.0
        with closing(self._connect()) as connection:
            connection.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS face_profiles (
                    employee_id INTEGER PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    approved_template_cipher BLOB,
                    pending_template_cipher BLOB,
                    pending_image_cipher BLOB,
                    version INTEGER NOT NULL DEFAULT 1,
                    enrolled_by TEXT NOT NULL,
                    enrolled_at TEXT NOT NULL,
                    decided_by TEXT,
                    decided_at TEXT,
                    consented_at TEXT NOT NULL,
                    consent_text TEXT NOT NULL,
                    expires_at INTEGER,
                    rejection_reason TEXT NOT NULL DEFAULT '',
                    reenroll_allowed INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_face_profiles_status ON face_profiles(status, enrolled_at);
                CREATE TABLE IF NOT EXISTS verify_attempts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    started_at INTEGER NOT NULL,
                    outcome TEXT NOT NULL CHECK(outcome IN ('pending','failed','success','ignored'))
                );
                CREATE INDEX IF NOT EXISTS idx_verify_attempts_user_time
                    ON verify_attempts(user_id, started_at);
                CREATE TABLE IF NOT EXISTS identify_attempts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_key TEXT NOT NULL,
                    started_at INTEGER NOT NULL,
                    outcome TEXT NOT NULL CHECK(outcome IN ('pending','failed','success','ignored'))
                );
                CREATE INDEX IF NOT EXISTS idx_identify_attempts_key_time
                    ON identify_attempts(client_key, started_at);
            """)
            profile_columns = {
                row["name"] for row in connection.execute("PRAGMA table_info(face_profiles)").fetchall()
            }
            if "reenroll_allowed" not in profile_columns:
                connection.execute(
                    "ALTER TABLE face_profiles ADD COLUMN reenroll_allowed INTEGER NOT NULL DEFAULT 0"
                )

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    def _encrypt(self, employee_id: int, purpose: str, value: bytes) -> bytes:
        nonce = os.urandom(12)
        aad = f"{employee_id}:{purpose}:v1".encode()
        return nonce + self.aes.encrypt(nonce, value, aad)

    def _decrypt(self, employee_id: int, purpose: str, value: bytes) -> bytes:
        nonce, encrypted = value[:12], value[12:]
        aad = f"{employee_id}:{purpose}:v1".encode()
        return self.aes.decrypt(nonce, encrypted, aad)

    def _decode_template(self, employee_id: int, encrypted: bytes) -> list[np.ndarray]:
        raw = self._decrypt(employee_id, "template", encrypted)
        values = json.loads(raw.decode("utf-8"))
        vectors = [np.asarray(value, dtype=np.float32).reshape(-1) for value in values]
        if not vectors or any(vector.size != 512 or not np.isfinite(vector).all() for vector in vectors):
            raise ValueError("Stored face template is invalid")
        return vectors

    def _find_duplicate_owner(
        self,
        connection: sqlite3.Connection,
        employee_id: int,
        candidate: np.ndarray,
    ) -> int | None:
        rows = connection.execute(
            """
            SELECT employee_id,approved_template_cipher,pending_template_cipher
            FROM face_profiles
            WHERE employee_id != ?
              AND (approved_template_cipher IS NOT NULL OR pending_template_cipher IS NOT NULL)
            """,
            (employee_id,),
        ).fetchall()
        for row in rows:
            stored_employee_id = int(row["employee_id"])
            for encrypted in (row["approved_template_cipher"], row["pending_template_cipher"]):
                if encrypted is None:
                    continue
                existing = _template_centroid(self._decode_template(stored_employee_id, encrypted))
                if _cosine(candidate, existing) >= DUPLICATE_THRESHOLD:
                    return stored_employee_id
        return None

    def _has_duplicate(
        self,
        connection: sqlite3.Connection,
        employee_id: int,
        candidate: np.ndarray,
    ) -> bool:
        return self._find_duplicate_owner(connection, employee_id, candidate) is not None

    def begin_verify_attempt(self, user_id: int) -> int | None:
        now = int(time.time())
        cutoff = now - VERIFY_FAILURE_WINDOW_SECONDS
        with self.lock, closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                connection.execute("DELETE FROM verify_attempts WHERE started_at <= ?", (cutoff,))
                row = connection.execute(
                    """
                    SELECT COUNT(*) AS attempt_count FROM verify_attempts
                    WHERE user_id=? AND outcome IN ('pending','failed')
                    """,
                    (user_id,),
                ).fetchone()
                if int(row["attempt_count"]) >= VERIFY_FAILURE_LIMIT:
                    connection.execute("COMMIT")
                    return None
                cursor = connection.execute(
                    "INSERT INTO verify_attempts(user_id,started_at,outcome) VALUES(?,?,'pending')",
                    (user_id, now),
                )
                attempt_id = int(cursor.lastrowid)
                connection.execute("COMMIT")
                return attempt_id
            except Exception:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                raise

    def finish_verify_attempt(self, attempt_id: int, outcome: str):
        if outcome not in ("failed", "success", "ignored"):
            raise ValueError("Invalid verification attempt outcome")
        with closing(self._connect()) as connection:
            connection.execute(
                "UPDATE verify_attempts SET outcome=? WHERE id=? AND outcome='pending'",
                (outcome, attempt_id),
            )

    def save_pending(
        self,
        employee_id: int,
        user_id: int,
        vectors: list[np.ndarray],
        image: bytes,
        enrolled_by: str,
        allow_self_reenroll: bool = False,
    ) -> dict:
        self.cleanup_expired()
        template = _template_centroid(vectors)
        vectors_blob = json.dumps([template.astype(float).tolist()], separators=(",", ":")).encode()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        now_ms = int(time.time() * 1000)
        expires_at = now_ms + REVIEW_EXPIRY_DAYS * 24 * 60 * 60 * 1000
        consent_text = "Tôi đồng ý để hệ thống xử lý dữ liệu khuôn mặt nhằm xác minh chấm công."
        with closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT user_id,status,approved_template_cipher,pending_template_cipher,reenroll_allowed FROM face_profiles WHERE employee_id=?",
                (employee_id,),
            ).fetchone()
            if existing and int(existing["user_id"]) != user_id:
                connection.execute("ROLLBACK")
                raise ProfileOwnerMismatch("Face profile owner mismatch")
            if existing and (existing["status"] == "pending" or existing["pending_template_cipher"]):
                connection.execute("ROLLBACK")
                raise EnrollmentConflict("A face review is already pending")
            is_reenroll = bool(existing and existing["approved_template_cipher"])
            reenroll_open = bool(existing and existing["reenroll_allowed"])
            self_matched = False
            if is_reenroll and not reenroll_open:
                if not allow_self_reenroll:
                    connection.execute("ROLLBACK")
                    raise EnrollmentConflict("HR approval is required before re-enrollment")
                try:
                    approved_centroid = _template_centroid(
                        self._decode_template(employee_id, existing["approved_template_cipher"])
                    )
                    self_matched = _cosine(template, approved_centroid) >= SELF_REENROLL_THRESHOLD
                except Exception:
                    self_matched = False
            elif is_reenroll:
                self_matched = True
            try:
                conflict_id = (
                    self._find_duplicate_owner(connection, employee_id, template)
                    if self._has_duplicate(connection, employee_id, template)
                    else None
                )
                if conflict_id is not None:
                    raise DuplicateFaceConflict("Face template matches another account", conflict_id)
                connection.execute("""
                INSERT INTO face_profiles(
                    employee_id,user_id,status,pending_template_cipher,pending_image_cipher,
                    version,enrolled_by,enrolled_at,consented_at,consent_text,expires_at,rejection_reason
                ) VALUES(?,?,'pending',?,?,1,?,?,?,?,?, '')
                ON CONFLICT(employee_id) DO UPDATE SET
                    user_id=excluded.user_id,
                    status=CASE WHEN face_profiles.approved_template_cipher IS NULL THEN 'pending' ELSE 're_enroll_pending' END,
                    pending_template_cipher=excluded.pending_template_cipher,
                    pending_image_cipher=excluded.pending_image_cipher,
                    version=face_profiles.version+1,
                    enrolled_by=excluded.enrolled_by,
                    enrolled_at=excluded.enrolled_at,
                    consented_at=CASE WHEN face_profiles.consented_at IS NULL OR face_profiles.consented_at=''
                        THEN excluded.consented_at ELSE face_profiles.consented_at END,
                    consent_text=CASE WHEN face_profiles.consented_at IS NULL OR face_profiles.consented_at=''
                        THEN excluded.consent_text ELSE face_profiles.consent_text END,
                    expires_at=excluded.expires_at,
                    rejection_reason='',
                    reenroll_allowed=0
                """, (
                    employee_id,
                    user_id,
                    self._encrypt(employee_id, "template", vectors_blob),
                    self._encrypt(employee_id, "pending-image", image),
                    enrolled_by,
                    now,
                    now,
                    consent_text,
                    expires_at,
                ))
                connection.execute("COMMIT")
            except Exception:
                connection.execute("ROLLBACK")
                raise
            return {"is_reenroll": is_reenroll, "self_matched": self_matched, "reenroll_open": reenroll_open}

    def profile(self, employee_id: int, user_id: int | None = None) -> dict | None:
        self.cleanup_expired()
        with closing(self._connect()) as connection:
            row = connection.execute(
                """
                SELECT employee_id,user_id,status,version,enrolled_by,enrolled_at,decided_by,decided_at,
                    consented_at,expires_at,rejection_reason,reenroll_allowed,pending_image_cipher
                FROM face_profiles WHERE employee_id=?
                """,
                (employee_id,),
            ).fetchone()
            if not row or (user_id is not None and int(row["user_id"]) != user_id):
                return None
            profile = dict(row)
            profile["reenroll_allowed"] = bool(profile["reenroll_allowed"])
            profile["has_pending_image"] = bool(profile.pop("pending_image_cipher"))
            return profile

    def profiles(self) -> list[dict]:
        self.cleanup_expired()
        with closing(self._connect()) as connection:
            rows = connection.execute(
                """
                SELECT employee_id,user_id,status,version,enrolled_by,enrolled_at,decided_by,decided_at,
                    consented_at,expires_at,rejection_reason,reenroll_allowed,pending_image_cipher
                FROM face_profiles ORDER BY enrolled_at DESC
                """
            ).fetchall()
            profiles = []
            for row in rows:
                profile = dict(row)
                profile["reenroll_allowed"] = bool(profile["reenroll_allowed"])
                profile["has_pending_image"] = bool(profile.pop("pending_image_cipher"))
                profiles.append(profile)
            return profiles

    def request_reenrollment(self, employee_id: int, user_id: int, reason: str) -> bool:
        self.cleanup_expired()
        expires_at = int(time.time() * 1000) + REVIEW_EXPIRY_DAYS * 24 * 60 * 60 * 1000
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with closing(self._connect()) as connection:
            cursor = connection.execute(
                """
                UPDATE face_profiles SET status='re_enroll_pending',rejection_reason=?,
                    enrolled_at=?,expires_at=?,reenroll_allowed=0
                WHERE employee_id=? AND user_id=? AND status='approved'
                    AND approved_template_cipher IS NOT NULL
                """,
                (reason, now, expires_at, employee_id, user_id),
            )
            return cursor.rowcount == 1

    def reopen_reenrollment(self, employee_id: int) -> bool:
        self.cleanup_expired()
        with closing(self._connect()) as connection:
            cursor = connection.execute(
                """
                UPDATE face_profiles SET status='approved',rejection_reason='',
                    expires_at=NULL,reenroll_allowed=1
                WHERE employee_id=? AND status='re_enroll_pending'
                    AND pending_template_cipher IS NULL AND approved_template_cipher IS NOT NULL
                """,
                (employee_id,),
            )
            return cursor.rowcount == 1

    def cleanup_expired(self):
        now_ms = int(time.time() * 1000)
        with closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("""
                UPDATE face_profiles
                SET pending_template_cipher=NULL,pending_image_cipher=NULL,
                    status='approved',expires_at=NULL
                WHERE status='re_enroll_pending' AND expires_at IS NOT NULL AND expires_at < ?
            """, (now_ms,))
            connection.execute("""
                DELETE FROM face_profiles
                WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < ?
            """, (now_ms,))
            connection.execute("COMMIT")

    def pending_profiles(self) -> list[dict]:
        self.cleanup_expired()
        with closing(self._connect()) as connection:
            rows = connection.execute("""
                SELECT employee_id,user_id,status,version,enrolled_by,enrolled_at,consented_at,expires_at,rejection_reason
                FROM face_profiles
                WHERE status IN ('pending','re_enroll_pending')
                ORDER BY enrolled_at
            """).fetchall()
            return [dict(row) for row in rows]

    def pending_image(self, employee_id: int) -> bytes | None:
        self.cleanup_expired()
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT pending_image_cipher FROM face_profiles WHERE employee_id=?",
                (employee_id,),
            ).fetchone()
            if not row or not row["pending_image_cipher"]:
                return None
            return self._decrypt(employee_id, "pending-image", row["pending_image_cipher"])

    def decide(self, employee_id: int, status: str, decided_by: str, reason: str) -> bool:
        self.cleanup_expired()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                row = connection.execute(
                    "SELECT status,pending_template_cipher,approved_template_cipher FROM face_profiles WHERE employee_id=?",
                    (employee_id,),
                ).fetchone()
                if not row:
                    connection.execute("ROLLBACK")
                    return False
                if not row["pending_template_cipher"]:
                    if status == "rejected" and row["status"] == "re_enroll_pending" and row["approved_template_cipher"]:
                        connection.execute("""
                            UPDATE face_profiles SET
                                status='approved',expires_at=NULL,reenroll_allowed=0,rejection_reason='',
                                decided_by=?,decided_at=?
                            WHERE employee_id=?
                        """, (decided_by, now, employee_id))
                        connection.execute("COMMIT")
                        return True
                    connection.execute("ROLLBACK")
                    return False
                if status == "approved":
                    candidate = _template_centroid(
                        self._decode_template(employee_id, row["pending_template_cipher"])
                    )
                    conflict_id = self._find_duplicate_owner(connection, employee_id, candidate)
                    if conflict_id is not None:
                        raise DuplicateFaceConflict("Face template matches another account", conflict_id)
                    connection.execute("""
                        UPDATE face_profiles SET
                            approved_template_cipher=pending_template_cipher,
                            pending_template_cipher=NULL,pending_image_cipher=NULL,
                            status='approved',expires_at=NULL,decided_by=?,decided_at=?,rejection_reason=''
                        WHERE employee_id=?
                    """, (decided_by, now, employee_id))
                else:
                    next_status = "approved" if row["approved_template_cipher"] else "rejected"
                    next_reason = "" if (
                        status == "rejected"
                        and row["status"] == "re_enroll_pending"
                        and row["approved_template_cipher"]
                    ) else reason
                    connection.execute("""
                        UPDATE face_profiles SET
                            pending_template_cipher=NULL,pending_image_cipher=NULL,
                            status=?,expires_at=NULL,decided_by=?,decided_at=?,rejection_reason=?
                        WHERE employee_id=?
                    """, (next_status, decided_by, now, next_reason, employee_id))
                connection.execute("COMMIT")
                return True
            except Exception:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                raise

    def approved_templates(self, employee_id: int, user_id: int) -> list[np.ndarray] | None:
        with closing(self._connect()) as connection:
            row = connection.execute("""
                SELECT approved_template_cipher,status,user_id FROM face_profiles WHERE employee_id=?
            """, (employee_id,)).fetchone()
            if not row or int(row["user_id"]) != user_id or not row["approved_template_cipher"]:
                return None
            if row["status"] not in ("approved", "re_enroll_pending"):
                return None
            return self._decode_template(employee_id, row["approved_template_cipher"])

    def all_approved_templates(self) -> list[tuple[int, list[np.ndarray]]]:
        # Chi don mau het han toi da 30s/lan de tranh mo transaction ghi DB tren moi luot quet.
        now_mono = time.monotonic()
        if now_mono - self._last_gallery_cleanup > 30.0:
            self.cleanup_expired()
            self._last_gallery_cleanup = now_mono
        with closing(self._connect()) as connection:
            rows = connection.execute("""
                SELECT employee_id,approved_template_cipher FROM face_profiles
                WHERE approved_template_cipher IS NOT NULL
                  AND status IN ('approved', 're_enroll_pending')
            """).fetchall()
            result: list[tuple[int, list[np.ndarray]]] = []
            for row in rows:
                employee_id = int(row["employee_id"])
                result.append((employee_id, self._decode_template(employee_id, row["approved_template_cipher"])))
            return result

    def delete_profile(self, employee_id: int) -> bool:
        with closing(self._connect()) as connection:
            cursor = connection.execute("DELETE FROM face_profiles WHERE employee_id=?", (employee_id,))
            return cursor.rowcount > 0

    def begin_identify_attempt(self, client_key: str) -> int | None:
        now = int(time.time())
        cutoff = now - IDENTIFY_FAILURE_WINDOW_SECONDS
        with self.lock, closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                connection.execute("DELETE FROM identify_attempts WHERE started_at <= ?", (cutoff,))
                row = connection.execute(
                    """
                    SELECT COUNT(*) AS attempt_count FROM identify_attempts
                    WHERE client_key=? AND outcome IN ('pending','failed')
                    """,
                    (client_key,),
                ).fetchone()
                if int(row["attempt_count"]) >= IDENTIFY_FAILURE_LIMIT:
                    connection.execute("COMMIT")
                    return None
                cursor = connection.execute(
                    "INSERT INTO identify_attempts(client_key,started_at,outcome) VALUES(?,?,'pending')",
                    (client_key, now),
                )
                attempt_id = int(cursor.lastrowid)
                connection.execute("COMMIT")
                return attempt_id
            except Exception:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                raise

    def finish_identify_attempt(self, attempt_id: int, outcome: str):
        if outcome not in ("failed", "success", "ignored"):
            raise ValueError("Invalid identification attempt outcome")
        with closing(self._connect()) as connection:
            connection.execute(
                "UPDATE identify_attempts SET outcome=? WHERE id=? AND outcome='pending'",
                (outcome, attempt_id),
            )


class EngineProvider:
    def __init__(self, engine, loader):
        self._engine = engine
        self._loader = loader
        self._lock = threading.Lock()

    def get(self):
        if self._engine is not None:
            return self._engine
        with self._lock:
            if self._engine is None:
                self._engine = self._loader()
            return self._engine


def create_app(
    *,
    db_path: Path | None = None,
    encryption_key: bytes | None = None,
    internal_token: str | None = None,
    engine: FaceEngine | None = None,
    guard: CaptureGuard | None = None,
    auto_approve: bool | None = None,
) -> FastAPI:
    key = encryption_key if encryption_key is not None else _encryption_key()
    token = internal_token if internal_token is not None else _internal_token()
    if len(key) != 32 or len(token.encode("utf-8")) < 32:
        raise RuntimeError("Face Service encryption key or internal token is invalid")

    store = FaceStore(db_path or DB_PATH, key)
    engine_provider = EngineProvider(engine, lambda: _load_local_engine())
    guard_provider = EngineProvider(guard, lambda: _load_local_guard())
    allow_auto_approve = AUTO_APPROVE if auto_approve is None else auto_approve
    application = FastAPI(title="HRM Face Service", docs_url=None, redoc_url=None)
    application.state.store = store
    application.state.engine_provider = engine_provider
    application.state.guard_provider = guard_provider
    application.add_middleware(RequestSizeLimitMiddleware, limit_bytes=MAX_REQUEST_BYTES)

    async def require_internal_token(
        x_internal_service_token: Annotated[str | None, Header()] = None,
    ):
        if not x_internal_service_token or not hmac.compare_digest(x_internal_service_token, token):
            raise HTTPException(status_code=401, detail={"code": "UNAUTHORIZED"})

    internal = Depends(require_internal_token)

    capture_messages = {
        "LIVENESS_CHECK_FAILED": "Phát hiện ảnh in hoặc màn hình chiếu. Vui lòng nhìn trực tiếp vào camera.",
        "CAPTURE_QUALITY_FAILED": "Ảnh chưa rõ nét, quá tối/sáng hoặc mặt bị nghiêng. Vui lòng chụp lại.",
        "ENROLLMENT_CAPTURE_FAILED": "Không nhận diện được khuôn mặt rõ ràng. Vui lòng chụp lại.",
    }

    def capture_error(code: str) -> HTTPException:
        return HTTPException(status_code=400, detail={"code": code, "message": capture_messages.get(code, "Khuôn mặt không hợp lệ")})

    def extract_one_sample(frame: str) -> tuple[FaceSample, bytes]:
        image, encoded = _decode_frame(frame)
        try:
            samples = engine_provider.get().analyze(image)
        except Exception as exc:
            raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from exc
        if len(samples) != 1:
            raise ValueError("Frame must contain exactly one clear face")
        sample = samples[0]
        vector = np.asarray(sample.embedding, dtype=np.float32).reshape(-1)
        if vector.size != 512 or not np.isfinite(vector).all():
            raise ValueError("Invalid server-generated embedding")
        try:
            guard_provider.get().check(image, sample)
        except CaptureRejected:
            raise
        except Exception as exc:
            raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from exc
        return FaceSample(vector, sample.bbox, sample.landmarks), encoded

    def analyze_candidate(frame: str) -> tuple[str, np.ndarray | None, FaceSample | None, Exception | None]:
        # Chay song song nhieu frame (ONNX Runtime nha GIL luc inference) de giam thoi gian trich embedding.
        try:
            image, _ = _decode_frame(frame)
        except (ValueError, UnidentifiedImageError, OSError):
            return ("invalid", None, None, None)
        try:
            samples = engine_provider.get().analyze(image)
        except Exception as exc:
            return ("error", None, None, exc)
        if len(samples) != 1:
            return ("invalid", None, None, None)
        sample = samples[0]
        vector = np.asarray(sample.embedding, dtype=np.float32).reshape(-1)
        if vector.size != 512 or not np.isfinite(vector).all():
            return ("invalid", None, None, None)
        norm = float(np.linalg.norm(vector))
        if norm <= 1e-8:
            return ("invalid", None, None, None)
        return ("ok", image, FaceSample(vector / norm, sample.bbox, sample.landmarks), None)

    def extract_live_samples(frames: list[str]) -> tuple[list[FaceSample], int]:
        """Lay cac frame hop le (co dung 1 mat, dat chat luong va anti-spoof), bo qua frame mo/ngoac ra vao.

        - Frame mo / lech tu the chi bi bo qua, khong lam hong ca luot quet nhu truoc.
        - Frame that bai liveness duoc dem; neu co bat ky frame liveness fail thi van tu choi de chong gian lan.
        """
        results = list(_ANALYZE_POOL.map(analyze_candidate, frames))
        for status, _, _, error in results:
            if status == "error":
                raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from error
        try:
            guard = guard_provider.get()
        except Exception as exc:
            raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from exc
        live_samples: list[FaceSample] = []
        spoof_failures = 0
        for status, image, sample, _ in results:
            if status != "ok" or image is None or sample is None:
                continue
            try:
                guard.check(image, sample)
            except CaptureRejected as exc:
                if exc.code == "LIVENESS_CHECK_FAILED":
                    spoof_failures += 1
                continue
            except Exception as exc:
                raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from exc
            live_samples.append(sample)
        return live_samples, spoof_failures

    @application.get("/health")
    def health():
        try:
            engine_provider.get()
            guard_provider.get()
        except Exception:
            return Response(
                content=json.dumps({"status": "not_ready", "service": "face", "reason": "MODEL_UNAVAILABLE"}),
                status_code=503,
                media_type="application/json",
            )
        return {"status": "ok", "service": "face"}

    @application.post("/internal/v1/enroll", dependencies=[internal])
    def enroll(payload: EnrollRequest):
        if payload.consent is not True:
            raise HTTPException(status_code=400, detail={"code": "CONSENT_REQUIRED"})
        vectors: list[np.ndarray] = []
        review_image: bytes | None = None
        try:
            for frame in payload.frames:
                sample, encoded = extract_one_sample(frame)
                vectors.append(sample.embedding)
                if review_image is None:
                    review_image = encoded
            if not _consistent_person(vectors):
                raise ValueError("Frames do not represent a consistent identity")
        except CaptureRejected as exc:
            raise capture_error(exc.code) from exc
        except (ValueError, UnidentifiedImageError, OSError) as exc:
            raise capture_error("ENROLLMENT_CAPTURE_FAILED") from exc
        if review_image is None:
            raise capture_error("ENROLLMENT_CAPTURE_FAILED")
        try:
            saved = store.save_pending(
                payload.employee_id,
                payload.user_id,
                vectors,
                review_image,
                payload.enrolled_by,
                allow_self_reenroll=payload.self_reenroll,
            )
        except ProfileOwnerMismatch as exc:
            raise HTTPException(status_code=409, detail={"code": "PROFILE_CONFLICT"}) from exc
        except DuplicateFaceConflict as exc:
            raise HTTPException(status_code=409, detail={"code": "FACE_ALREADY_ENROLLED", "conflict_employee_id": exc.conflict_employee_id}) from exc
        except EnrollmentConflict as exc:
            raise HTTPException(status_code=409, detail={"code": "ENROLLMENT_CONFLICT"}) from exc
        decided_status = "re_enroll_pending" if saved["is_reenroll"] else "pending"
        # Đăng ký mới: tự duyệt như trước. Cập nhật lại: chỉ tự duyệt nếu mẫu mới khớp mẫu cũ của chính ngưới đó
        # (hoặc HR đã mở quyền); nếu khác mặt thì giữ ở re_enroll_pending cho HR kiểm tra, mẫu cũ vẫn quét được.
        auto_approvable = not saved["is_reenroll"] or saved["self_matched"] or saved["reenroll_open"]
        if allow_auto_approve and payload.auto_approve and auto_approvable:
            try:
                if store.decide(payload.employee_id, "approved", "system@face-service", ""):
                    decided_status = "approved"
            except DuplicateFaceConflict as exc:
                raise HTTPException(status_code=409, detail={"code": "FACE_ALREADY_ENROLLED", "conflict_employee_id": exc.conflict_employee_id}) from exc
        return {
            "ok": True,
            "employee_id": payload.employee_id,
            "status": decided_status,
            "reenroll": saved["is_reenroll"],
            "self_matched": saved["self_matched"],
        }

    @application.get("/internal/v1/health", dependencies=[internal])
    def internal_health():
        return {"status": "ok", "service": "face"}

    @application.get("/internal/v1/enrollments", dependencies=[internal])
    def list_enrollments():
        return store.pending_profiles()

    @application.get("/internal/v1/profiles", dependencies=[internal])
    def list_profiles():
        return store.profiles()

    @application.get("/internal/v1/profiles/{employee_id}", dependencies=[internal])
    def get_profile(employee_id: int):
        profile = store.profile(employee_id)
        if profile is None:
            raise HTTPException(status_code=404, detail={"code": "NOT_FOUND"})
        return profile

    @application.post("/internal/v1/profiles/{employee_id}/re-enroll-request", dependencies=[internal])
    def request_reenrollment(employee_id: int, payload: dict):
        user_id = payload.get("user_id")
        reason = str(payload.get("reason", "")).strip()
        if not isinstance(user_id, int) or user_id < 1:
            raise HTTPException(status_code=400, detail={"code": "INVALID_REQUEST"})
        if not reason:
            raise HTTPException(status_code=400, detail={"code": "REASON_REQUIRED"})
        if not store.request_reenrollment(employee_id, user_id, reason):
            raise HTTPException(status_code=409, detail={"code": "REENROLL_NOT_ALLOWED"})
        return {"ok": True, "status": "re_enroll_pending"}

    @application.put("/internal/v1/profiles/{employee_id}/reopen", dependencies=[internal])
    def reopen_reenrollment(employee_id: int):
        if not store.reopen_reenrollment(employee_id):
            raise HTTPException(status_code=409, detail={"code": "REENROLL_NOT_PENDING"})
        return {"ok": True, "status": "approved", "reenroll_allowed": True}

    @application.delete("/internal/v1/profiles/{employee_id}", dependencies=[internal])
    def delete_profile(employee_id: int):
        deleted = store.delete_profile(employee_id)
        if not deleted:
            raise HTTPException(status_code=404, detail={"code": "NOT_FOUND"})
        return {"ok": True, "deleted": True, "employee_id": employee_id}

    @application.get("/internal/v1/enrollments/{employee_id}/image", dependencies=[internal])
    def enrollment_image(employee_id: int):
        image = store.pending_image(employee_id)
        if image is None:
            raise HTTPException(status_code=404, detail={"code": "NOT_FOUND"})
        return {"data_url": "data:image/jpeg;base64," + base64.b64encode(image).decode("ascii")}

    @application.put("/internal/v1/enrollments/{employee_id}/decision", dependencies=[internal])
    def decide_enrollment(employee_id: int, payload: DecisionRequest):
        if payload.status == "rejected" and not payload.reason.strip():
            raise HTTPException(status_code=400, detail={"code": "REJECTION_REASON_REQUIRED"})
        try:
            decided = store.decide(employee_id, payload.status, payload.decided_by, payload.reason.strip())
        except DuplicateFaceConflict as exc:
            raise HTTPException(status_code=409, detail={"code": "FACE_ALREADY_ENROLLED", "conflict_employee_id": exc.conflict_employee_id}) from exc
        if not decided:
            raise HTTPException(status_code=409, detail={"code": "NO_PENDING_ENROLLMENT"})
        return {"ok": True, "status": payload.status}

    @application.post("/internal/v1/verify", dependencies=[internal])
    def verify(payload: VerifyRequest):
        # Tab HRM (đã đăng nhập) chạy xuyên suốt: không đếm lỗi, không khóa tài khoản.
        # Anti-spoofing (MiniFASNet) van bat buoc dat; dung centroid cua cac frame song nhat de khop chuan hon.
        live_samples, spoof_failures = extract_live_samples(payload.frames)
        if not live_samples or spoof_failures > 0:
            return {"verified": False, "code": "FACE_CHECK_FAILED"}
        live_vectors = [sample.embedding for sample in live_samples]
        if not _consistent_person(live_vectors):
            return {"verified": False, "code": "FACE_CHECK_FAILED"}
        templates = store.approved_templates(payload.employee_id, payload.user_id)
        if not templates:
            return {"verified": False, "code": "FACE_CHECK_FAILED"}
        probe = _template_centroid(live_vectors)
        score = max(_cosine(probe, template) for template in templates)
        if score < MATCH_THRESHOLD:
            return {"verified": False, "code": "FACE_CHECK_FAILED"}
        return {"verified": True, "code": "FACE_VERIFIED"}

    @application.post("/internal/v1/presence", dependencies=[internal])
    def presence(payload: PresenceRequest):
        """Kiosk hỏi nhanh "có khuôn mặt trong khung không" để tự quét / tự nghỉ.

        Chỉ chạy bộ phát hiện, không trích embedding, không tính vào giới hạn thử sai.
        """
        try:
            image, _ = _decode_frame(payload.frame)
        except ValueError:
            return {"face": False, "count": 0}
        try:
            engine = engine_provider.get()
            guide = getattr(engine, "guide", None)
            if callable(guide):
                return guide(image)
            detect = getattr(engine, "detect", None)
            count = int(detect(image)) if callable(detect) else len(engine.analyze(image))
        except Exception as exc:
            raise HTTPException(status_code=503, detail={"code": "FACE_SERVICE_UNAVAILABLE"}) from exc
        return {"face": count > 0, "count": max(0, count)}

    @application.post("/internal/v1/identify", dependencies=[internal])
    def identify(payload: IdentifyRequest):
        attempt_id = store.begin_identify_attempt(payload.client_key)
        if attempt_id is None:
            raise HTTPException(status_code=429, detail={"code": "FACE_TEMPORARILY_BLOCKED"})

        outcome = "ignored"
        try:
            live_samples, spoof_failures = extract_live_samples(payload.frames)
            if not live_samples:
                # Khung trong / anh mo khong tinh vao phanh; anh gian lan liveness van tinh.
                outcome = "failed" if spoof_failures > 0 else "ignored"
                return {"identified": False, "code": "FACE_NOT_IDENTIFIED"}
            if spoof_failures > 0:
                outcome = "failed"
                return {"identified": False, "code": "FACE_NOT_IDENTIFIED"}
            live_vectors = [sample.embedding for sample in live_samples]
            if not _consistent_person(live_vectors):
                outcome = "failed"
                return {"identified": False, "code": "FACE_NOT_IDENTIFIED"}
            gallery = store.all_approved_templates()
            if not gallery:
                outcome = "failed"
                return {"identified": False, "code": "FACE_NOT_IDENTIFIED"}
            # So khop bang vector trung binh (centroid) cua cac frame dat chuan -> on dinh, it bi nhiu 1 frame.
            probe = _template_centroid(live_vectors)
            ranked = []
            for employee_id, templates in gallery:
                score = max(_cosine(probe, template) for template in templates)
                ranked.append((score, employee_id))
            ranked.sort(reverse=True)
            best_score, best_employee = ranked[0]
            second_score = ranked[1][0] if len(ranked) > 1 else -1.0
            if best_score < IDENTIFY_THRESHOLD or best_score - second_score < IDENTIFY_MARGIN:
                outcome = "failed"
                return {"identified": False, "code": "FACE_NOT_IDENTIFIED"}
            outcome = "success"
            return {"identified": True, "employee_id": best_employee, "code": "FACE_IDENTIFIED"}
        finally:
            store.finish_identify_attempt(attempt_id, outcome)

    return application


app = create_app()
