import base64
import atexit
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from evaluate_thresholds import pairwise_scores
from try_api import _read_frames, _validate_local_base_url

TOKEN = "test-internal-service-token-for-face"
DEFAULT_TEST_DIR = tempfile.TemporaryDirectory()
atexit.register(DEFAULT_TEST_DIR.cleanup)
os.environ.setdefault("INTERNAL_SERVICE_TOKEN", TOKEN)
os.environ.setdefault("FACE_SERVICE_ENCRYPTION_KEY", "6b" * 32)
os.environ.setdefault(
    "FACE_SERVICE_DB_FILE",
    str(Path(DEFAULT_TEST_DIR.name) / "default-app.db"),
)

from app import CaptureRejected, FaceSample, MAX_REQUEST_BYTES, ModelUnavailable, create_app


class FakeEngine:
    def analyze(self, image: np.ndarray) -> list[FaceSample]:
        marker = int(image[0, 0, 2])
        vector = np.zeros(512, dtype=np.float32)
        vector[marker % 512] = 1.0
        bbox = np.array([20, 20, 140, 140], dtype=np.float32)
        return [FaceSample(vector, bbox)]


class FakeGuard:
    def __init__(self, reject_code: str | None = None):
        self.reject_code = reject_code
        self.checked = 0

    def check(self, image: np.ndarray, sample: FaceSample) -> None:
        self.checked += 1
        if self.reject_code:
            raise CaptureRejected(self.reject_code)




def jpeg_data_url(marker: int = 1) -> str:
    image = Image.new("RGB", (160, 160), (marker, 20, 30))
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(output.getvalue()).decode("ascii")


class FaceServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp.name) / "face.db"
        self.client = TestClient(create_app(
            db_path=self.db_path,
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=FakeGuard(),
            auto_approve=False,
        ))
        self.headers = {"X-Internal-Service-Token": TOKEN}

    def tearDown(self):
        self.client.close()
        self.temp.cleanup()

    def enroll_and_approve(self, employee_id: int = 10, user_id: int = 20):
        response = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": employee_id,
                "user_id": user_id,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
            },
        )
        self.assertEqual(response.status_code, 200)
        decision = self.client.put(
            f"/internal/v1/enrollments/{employee_id}/decision",
            headers=self.headers,
            json={
                "status": "approved",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
            },
        )
        self.assertEqual(decision.status_code, 200)

    def test_internal_health_requires_the_shared_service_token(self):
        unauthorized = self.client.get("/internal/v1/health")
        authorized = self.client.get("/internal/v1/health", headers=self.headers)
        self.assertEqual(unauthorized.status_code, 401)
        self.assertEqual(authorized.status_code, 200)
        self.assertEqual(authorized.json(), {"status": "ok", "service": "face"})

    def test_enrollment_calculates_and_persists_server_template_then_hr_approves(self):
        response = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "pending")
        rows = self.client.get("/internal/v1/enrollments", headers=self.headers).json()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["employee_id"], 10)
        self.assertNotIn("template", rows[0])

        image = self.client.get("/internal/v1/enrollments/10/image", headers=self.headers)
        self.assertEqual(image.status_code, 200)
        self.assertTrue(image.json()["data_url"].startswith("data:image/jpeg;base64,"))

        decision = self.client.put(
            "/internal/v1/enrollments/10/decision",
            headers=self.headers,
            json={
                "status": "approved",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
            },
        )
        self.assertEqual(decision.status_code, 200)
        self.assertEqual(self.client.get("/internal/v1/enrollments/10/image", headers=self.headers).status_code, 404)

    def test_second_enrollment_waits_for_hr_reopen(self):
        payload = {
            "employee_id": 10,
            "user_id": 20,
            "frames": [jpeg_data_url(1)] * 3,
            "consent": True,
            "enrolled_by": "employee@example.test",
        }
        self.assertEqual(self.client.post("/internal/v1/enroll", headers=self.headers, json=payload).status_code, 200)
        pending_conflict = self.client.post("/internal/v1/enroll", headers=self.headers, json=payload)
        self.assertEqual(pending_conflict.status_code, 409)
        self.assertEqual(pending_conflict.json()["detail"]["code"], "ENROLLMENT_CONFLICT")

    def test_self_reenroll_auto_updates_matching_face_and_queues_mismatches_for_hr(self):
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "auto-reenroll.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=FakeGuard(),
            auto_approve=True,
        ))
        self.addCleanup(client.close)
        headers = self.headers

        first = client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3,
                "consent": True, "enrolled_by": "nv@example.test", "auto_approve": True,
            },
        )
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json()["status"], "approved")

        # Không bật self_reenroll thì vẫn chặn đăng ký lại khi chưa được HR mở quyền.
        blocked = client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3,
                "consent": True, "enrolled_by": "nv@example.test", "auto_approve": True,
            },
        )
        self.assertEqual(blocked.status_code, 409)
        self.assertEqual(blocked.json()["detail"]["code"], "ENROLLMENT_CONFLICT")

        # Cùng khuôn mặt (mẫu mới khớp mẫu cũ): tự cập nhật và duyệt ngay, không cần HR mở quyền.
        same = client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3,
                "consent": True, "enrolled_by": "nv@example.test",
                "auto_approve": True, "self_reenroll": True,
            },
        )
        self.assertEqual(same.status_code, 200)
        self.assertEqual(same.json()["status"], "approved")
        self.assertTrue(same.json()["reenroll"])
        self.assertTrue(same.json()["self_matched"])
        profile = client.get("/internal/v1/profiles/10", headers=headers).json()
        self.assertEqual(profile["status"], "approved")
        self.assertFalse(profile["has_pending_image"])
        verified = client.post(
            "/internal/v1/verify",
            headers=headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3},
        )
        self.assertEqual(verified.json()["verified"], True)

        # Khác khuôn mặt: KHÔNG tự duyệt — giữ mẫu cũ để quét, đưa mẫu mới vào hàng chờ HR.
        stranger = client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(200)] * 3,
                "consent": True, "enrolled_by": "nv@example.test",
                "auto_approve": True, "self_reenroll": True,
            },
        )
        self.assertEqual(stranger.status_code, 200)
        self.assertEqual(stranger.json()["status"], "re_enroll_pending")
        self.assertFalse(stranger.json()["self_matched"])
        old_still_works = client.post(
            "/internal/v1/verify",
            headers=headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3},
        )
        self.assertEqual(old_still_works.json()["verified"], True)
        new_face_does_not_work_yet = client.post(
            "/internal/v1/verify",
            headers=headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(200)] * 3},
        )
        self.assertEqual(new_face_does_not_work_yet.json()["verified"], False)
        pending_rows = client.get("/internal/v1/enrollments", headers=headers).json()
        self.assertEqual([row["employee_id"] for row in pending_rows], [10])

        # Yêu cầu cũ kiểu chờ HR mở quyền (re_enroll_pending chưa có template) vẫn chụp mới trực tiếp được.
        reopened_client = client
        # Duyệt thẳng mẫu HR chưa duyệt để làm sạch rồi tạo lại trạng thái yêu cầu cũ.
        rejected = reopened_client.put(
            "/internal/v1/enrollments/10/decision",
            headers=headers,
            json={"status": "rejected", "decided_by": "hr@example.test", "decided_role": "hr", "reason": "Sai mặt"},
        )
        self.assertEqual(rejected.status_code, 200)
        req_old = reopened_client.post(
            "/internal/v1/profiles/10/re-enroll-request",
            headers=headers,
            json={"user_id": 20, "reason": "Cap nhat lai"},
        )
        self.assertEqual(req_old.status_code, 200)
        direct_after_old_request = reopened_client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(40)] * 3,
                "consent": True, "enrolled_by": "nv@example.test",
                "auto_approve": True, "self_reenroll": True,
            },
        )
        self.assertEqual(direct_after_old_request.status_code, 200)
        self.assertEqual(direct_after_old_request.json()["status"], "approved")

    def test_self_reenroll_still_blocks_face_already_enrolled_to_another_account(self):
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "self-reenroll-dup.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=FakeGuard(),
            auto_approve=True,
        ))
        self.addCleanup(client.close)
        headers = self.headers
        for emp, usr, marker in ((10, 20, 40), (11, 21, 200)):
            resp = client.post(
                "/internal/v1/enroll",
                headers=headers,
                json={
                    "employee_id": emp, "user_id": usr, "frames": [jpeg_data_url(marker)] * 3,
                    "consent": True, "enrolled_by": "nv@example.test",
                    "auto_approve": True, "self_reenroll": True,
                },
            )
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.json()["status"], "approved")
        dup = client.post(
            "/internal/v1/enroll",
            headers=headers,
            json={
                "employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(200)] * 3,
                "consent": True, "enrolled_by": "nv@example.test",
                "auto_approve": True, "self_reenroll": True,
            },
        )
        self.assertEqual(dup.status_code, 409)
        self.assertEqual(dup.json()["detail"]["code"], "FACE_ALREADY_ENROLLED")

    def test_verify_is_one_to_one_and_does_not_return_similarity(self):
        self.enroll_and_approve()
        matched = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
            },
        )
        self.assertEqual(matched.status_code, 200)
        self.assertEqual(matched.json(), {"verified": True, "code": "FACE_VERIFIED"})

        wrong_user = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 21,
                "frames": [jpeg_data_url(1)] * 3,
            },
        )
        self.assertEqual(wrong_user.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})
        wrong_face = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(2)] * 3,
            },
        )
        self.assertEqual(wrong_face.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})

    def test_verify_rejects_mixed_identity_frames(self):
        self.enroll_and_approve()
        response = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1), jpeg_data_url(2), jpeg_data_url(1)],
            },
        )
        self.assertEqual(response.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})

    def test_enrollment_cannot_rebind_existing_face_profile_to_another_user(self):
        self.enroll_and_approve()
        response = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 21,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "other@example.test",
            },
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"]["code"], "PROFILE_CONFLICT")

    def test_rejects_client_supplied_embedding_fields_and_missing_consent(self):
        base = {
            "employee_id": 10,
            "user_id": 20,
            "frames": [jpeg_data_url(1)] * 3,
            "consent": False,
            "enrolled_by": "employee@example.test",
        }
        response = self.client.post("/internal/v1/enroll", headers=self.headers, json=base)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["code"], "CONSENT_REQUIRED")
        base["consent"] = True
        base["descriptor"] = [0.1] * 512
        response = self.client.post("/internal/v1/enroll", headers=self.headers, json=base)
        self.assertEqual(response.status_code, 422)

    def test_requires_internal_authentication(self):
        response = self.client.get("/internal/v1/enrollments")
        self.assertEqual(response.status_code, 401)

    def test_request_body_size_is_limited_before_json_parsing(self):
        response = self.client.post(
            "/internal/v1/enroll",
            headers={**self.headers, "Content-Type": "application/json"},
            content=b"x" * (MAX_REQUEST_BYTES + 1),
        )
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.json()["detail"]["code"], "REQUEST_TOO_LARGE")

    def test_enrollment_rejects_duplicate_of_pending_and_approved_profiles(self):
        first = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
            },
        )
        self.assertEqual(first.status_code, 200)
        duplicate_pending = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 11,
                "user_id": 21,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "other@example.test",
            },
        )
        self.assertEqual(duplicate_pending.status_code, 409)
        self.assertEqual(duplicate_pending.json()["detail"]["code"], "FACE_ALREADY_ENROLLED")
        self.assertEqual(duplicate_pending.json()["detail"]["conflict_employee_id"], 10)

        approved = self.client.put(
            "/internal/v1/enrollments/10/decision",
            headers=self.headers,
            json={
                "status": "approved",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
            },
        )
        self.assertEqual(approved.status_code, 200)
        duplicate_approved = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 12,
                "user_id": 22,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "third@example.test",
            },
        )
        self.assertEqual(duplicate_approved.status_code, 409)
        self.assertEqual(duplicate_approved.json()["detail"]["code"], "FACE_ALREADY_ENROLLED")

    def test_hr_cannot_approve_template_that_conflicts_with_another_account(self):
        self.enroll_and_approve()
        store = self.client.app.state.store
        with patch.object(store, "_has_duplicate", return_value=False):
            staged = self.client.post(
                "/internal/v1/enroll",
                headers=self.headers,
                json={
                    "employee_id": 11,
                    "user_id": 21,
                    "frames": [jpeg_data_url(1)] * 3,
                    "consent": True,
                    "enrolled_by": "other@example.test",
                },
            )
        self.assertEqual(staged.status_code, 200)
        decision = self.client.put(
            "/internal/v1/enrollments/11/decision",
            headers=self.headers,
            json={
                "status": "approved",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
            },
        )
        self.assertEqual(decision.status_code, 409)
        self.assertEqual(decision.json()["detail"]["code"], "FACE_ALREADY_ENROLLED")

    def test_verify_never_locks_out_authenticated_account(self):
        """Tab HRM (1:1) chạy xuyên suốt: dù quét sai nhiều lần vẫn không bị khóa 10 phút."""
        self.enroll_and_approve()
        payload = {
            "employee_id": 10,
            "user_id": 20,
            "frames": [jpeg_data_url(2)] * 3,
        }
        initial_time = 1_700_000_000
        with patch("app.time.time", return_value=initial_time):
            for _ in range(12):
                failed = self.client.post("/internal/v1/verify", headers=self.headers, json=payload)
                self.assertEqual(failed.status_code, 200)
                self.assertEqual(failed.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})
            # Ngay sau chuỗi thất bại, quét đúng vẫn được chấp nhận (không 429).
            matched = self.client.post(
                "/internal/v1/verify", headers=self.headers,
                json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(1)] * 3},
            )
            self.assertEqual(matched.status_code, 200)
            self.assertEqual(matched.json(), {"verified": True, "code": "FACE_VERIFIED"})

            other_enrollment = self.client.post(
                "/internal/v1/enroll",
                headers=self.headers,
                json={
                    "employee_id": 11,
                    "user_id": 21,
                    "frames": [jpeg_data_url(3)] * 3,
                    "consent": True,
                    "enrolled_by": "other@example.test",
                },
            )
            self.assertEqual(other_enrollment.status_code, 200)
            other_approval = self.client.put(
                "/internal/v1/enrollments/11/decision",
                headers=self.headers,
                json={
                    "status": "approved",
                    "decided_by": "hr@example.test",
                    "decided_role": "hr",
                },
            )
            self.assertEqual(other_approval.status_code, 200)
            other_account = self.client.post(
                "/internal/v1/verify",
                headers=self.headers,
                json={
                    "employee_id": 11,
                    "user_id": 21,
                    "frames": [jpeg_data_url(3)] * 3,
                },
            )
            self.assertEqual(other_account.json(), {"verified": True, "code": "FACE_VERIFIED"})

    def test_verify_rejects_client_supplied_embedding(self):
        response = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "embedding": [0.1] * 512,
            },
        )
        self.assertEqual(response.status_code, 422)

    def test_verify_requires_exactly_three_frames_and_rejects_client_ip(self):
        for frames in ([jpeg_data_url(1)] * 2, [jpeg_data_url(1)] * 4):
            response = self.client.post(
                "/internal/v1/verify",
                headers=self.headers,
                json={"employee_id": 10, "user_id": 20, "frames": frames},
            )
            self.assertEqual(response.status_code, 422)
        with_client_ip = self.client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "client_ip": "192.168.10.20",
            },
        )
        self.assertEqual(with_client_ip.status_code, 422)

    def test_service_fails_closed_when_inference_model_is_unavailable(self):
        app = create_app(
            db_path=Path(self.temp.name) / "missing-model.db",
            encryption_key=b"m" * 32,
            internal_token=TOKEN,
        )
        client = TestClient(app)
        with patch("app._load_local_engine", side_effect=ModelUnavailable("missing model")):
            health = client.get("/health")
            verify = client.post(
                "/internal/v1/verify",
                headers=self.headers,
                json={
                    "employee_id": 10,
                    "user_id": 20,
                    "frames": [jpeg_data_url(1)] * 3,
                },
            )
        client.close()
        self.assertEqual(health.status_code, 503)
        self.assertEqual(verify.status_code, 503)
        self.assertEqual(verify.json()["detail"]["code"], "FACE_SERVICE_UNAVAILABLE")

    def test_offline_evaluator_reports_same_and_different_person_pairs(self):
        samples = {
            "alice": [
                ("a.jpg", np.array([1.0, 0.0], dtype=np.float32)),
                ("b.jpg", np.array([1.0, 0.0], dtype=np.float32)),
            ],
            "bob": [
                ("c.jpg", np.array([0.0, 1.0], dtype=np.float32)),
                ("d.jpg", np.array([0.0, 1.0], dtype=np.float32)),
            ],
        }
        scores = pairwise_scores(samples)
        same = [score[-1] for score in scores if score[0] == "same"]
        different = [score[-1] for score in scores if score[0] == "different"]
        self.assertEqual(len(same), 2)
        self.assertTrue(all(score > 0.99 for score in same))
        self.assertEqual(len(different), 4)
        self.assertTrue(all(abs(score) < 1e-6 for score in different))

    def test_api_test_helper_only_allows_loopback_urls(self):
        self.assertEqual(_validate_local_base_url("http://127.0.0.1:3006/"), "http://127.0.0.1:3006")
        for url in ("https://127.0.0.1:3006", "http://example.com:3006", "http://127.0.0.1:3006/path"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                _validate_local_base_url(url)

    def test_api_test_helper_encodes_exactly_three_local_jpegs(self):
        image_paths = []
        for index in range(3):
            image_path = Path(self.temp.name) / f"camera-{index}.jpg"
            image_path.write_bytes(base64.b64decode(jpeg_data_url(index + 1).split(",", 1)[1]))
            image_paths.append(image_path)
        frames = _read_frames(image_paths)
        self.assertEqual(len(frames), 3)
        self.assertTrue(all(frame.startswith("data:image/jpeg;base64,") for frame in frames))
        with self.assertRaises(ValueError):
            _read_frames(image_paths[:2])

    def test_hr_rejection_requires_reason_and_destroys_pending_review_image(self):
        self.enroll_and_approve()
        request = self.client.post(
            "/internal/v1/profiles/10/re-enroll-request",
            headers=self.headers,
            json={"user_id": 20, "reason": "Update approved face template"},
        )
        self.assertEqual(request.status_code, 200)
        reopened = self.client.put("/internal/v1/profiles/10/reopen", headers=self.headers)
        self.assertEqual(reopened.status_code, 200)
        enrolled = self.client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
            },
        )
        self.assertEqual(enrolled.status_code, 200)
        rejected = self.client.put(
            "/internal/v1/enrollments/10/decision",
            headers=self.headers,
            json={
                "status": "rejected",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
                "reason": "",
            },
        )
        self.assertEqual(rejected.status_code, 400)
        rejected = self.client.put(
            "/internal/v1/enrollments/10/decision",
            headers=self.headers,
            json={
                "status": "rejected",
                "decided_by": "hr@example.test",
                "decided_role": "hr",
                "reason": "HR xác minh không đúng người",
            },
        )
        self.assertEqual(rejected.status_code, 200)
        self.assertEqual(self.client.get("/internal/v1/enrollments/10/image", headers=self.headers).status_code, 404)

    def test_guard_rejects_spoofed_enrollment_frames_and_erases_nothing(self):
        guard = FakeGuard("LIVENESS_CHECK_FAILED")
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "spoof.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=guard,
            auto_approve=True,
        ))
        response = client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        client.close()
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["code"], "LIVENESS_CHECK_FAILED")
        self.assertIn("message", response.json()["detail"])
        self.assertEqual(guard.checked, 1)

    def test_guard_rejects_spoofed_verify_frames_and_counts_failure(self):
        self.enroll_and_approve()
        guard = FakeGuard("LIVENESS_CHECK_FAILED")
        client = TestClient(create_app(
            db_path=self.db_path,
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=guard,
            auto_approve=False,
        ))
        response = client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(1)] * 3},
        )
        client.close()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})
        self.assertEqual(guard.checked, 3)

    def test_verify_skips_blurry_frame_but_rejects_partial_spoof_mix(self):
        self.enroll_and_approve()

        class FlakyGuard(FakeGuard):
            def __init__(self, fail_index, code):
                super().__init__(None)
                self.fail_index = fail_index
                self.code = code
                self.calls = 0

            def check(self, image, sample):
                index = self.calls
                self.calls += 1
                if index == self.fail_index:
                    raise CaptureRejected(self.code)

        # 1 trong 3 frame bi mo (chat luong) -> van nhan dien thanh cong nho 2 frame con lai.
        blurry_guard = FlakyGuard(0, "CAPTURE_QUALITY_FAILED")
        client = TestClient(create_app(
            db_path=self.db_path, encryption_key=b"k" * 32, internal_token=TOKEN,
            engine=FakeEngine(), guard=blurry_guard, auto_approve=False,
        ))
        ok_res = client.post(
            "/internal/v1/verify", headers=self.headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(1)] * 3},
        )
        client.close()
        self.assertEqual(ok_res.json(), {"verified": True, "code": "FACE_VERIFIED"})

        # 1 frame lech liveness nhung 2 frame con lai song -> van tu choi (khong ha bao mat chong gian lan).
        mix_guard = FlakyGuard(2, "LIVENESS_CHECK_FAILED")
        mix_client = TestClient(create_app(
            db_path=self.db_path, encryption_key=b"k" * 32, internal_token=TOKEN,
            engine=FakeEngine(), guard=mix_guard, auto_approve=False,
        ))
        mix_res = mix_client.post(
            "/internal/v1/verify", headers=self.headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(1)] * 3},
        )
        mix_client.close()
        self.assertEqual(mix_res.json(), {"verified": False, "code": "FACE_CHECK_FAILED"})

    def test_auto_approval_bypasses_hr_queue_when_all_gates_pass(self):
        guard = FakeGuard()
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "auto.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=guard,
            auto_approve=True,
        ))
        response = client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "approved")
        self.assertEqual(guard.checked, 3)
        self.assertEqual(client.get("/internal/v1/enrollments", headers=self.headers).json(), [])
        profile = client.get("/internal/v1/profiles/10", headers=self.headers).json()
        self.assertEqual(profile["status"], "approved")
        self.assertEqual(profile["decided_by"], "system@face-service")
        self.assertFalse(profile["has_pending_image"])
        verified = client.post(
            "/internal/v1/verify",
            headers=self.headers,
            json={"employee_id": 10, "user_id": 20, "frames": [jpeg_data_url(1)] * 3},
        )
        self.assertEqual(verified.json(), {"verified": True, "code": "FACE_VERIFIED"})
        client.close()

    def test_auto_approval_still_rejects_duplicate_faces(self):
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "auto-dup.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=FakeGuard(),
            auto_approve=True,
        ))
        payload = {
            "user_id": 20,
            "frames": [jpeg_data_url(1)] * 3,
            "consent": True,
            "enrolled_by": "employee@example.test",
            "auto_approve": True,
        }
        first = client.post("/internal/v1/enroll", headers=self.headers, json={**payload, "employee_id": 10})
        self.assertEqual(first.status_code, 200)
        duplicate = client.post("/internal/v1/enroll", headers=self.headers, json={**payload, "employee_id": 11, "user_id": 21})
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.json()["detail"]["code"], "FACE_ALREADY_ENROLLED")
        client.close()

    def test_auto_approval_disabled_keeps_hr_queue(self):
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "manual.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=FakeGuard(),
            auto_approve=False,
        ))
        response = client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        self.assertEqual(response.json()["status"], "pending")
        self.assertEqual(len(client.get("/internal/v1/enrollments", headers=self.headers).json()), 1)
        client.close()

    def test_local_capture_guard_liveness_uses_live_class_and_raw_input(self):
        import cv2
        from app import REPO_ROOT, _load_local_engine, _load_local_guard
        guard = _load_local_guard()
        real = cv2.imread(str(REPO_ROOT / "face-samples" / "me1.jpg"))
        self.assertIsNotNone(real)
        sample = _load_local_engine().analyze(real)[0]
        self.assertGreaterEqual(guard._liveness_score(real, sample.bbox), 0.75)
        black = np.zeros((160, 160, 3), dtype=np.uint8)
        self.assertLess(guard._liveness_score(black, np.array([20, 20, 140, 140], dtype=np.float32)), 0.75)

    def test_local_capture_guard_quality_rejects_blur_dark_and_turned_face(self):
        import cv2
        from app import _load_local_guard
        guard = _load_local_guard()
        sharp = np.full((160, 160, 3), 130, dtype=np.uint8)
        cv2.rectangle(sharp, (40, 40), (120, 120), (30, 30, 30), 2)
        cv2.line(sharp, (40, 40), (120, 120), (10, 10, 10), 1)
        blur = cv2.GaussianBlur(sharp, (15, 15), 0)
        dark = np.full((160, 160, 3), 10, dtype=np.uint8)
        cv2.rectangle(dark, (40, 40), (120, 120), (30, 30, 30), 2)
        bbox = np.array([30, 30, 130, 130], dtype=np.float32)
        kps = np.array([[60, 70], [100, 70], [80, 80], [65, 110], [95, 110]], dtype=np.float32)
        good = FaceSample(np.zeros(512, dtype=np.float32), bbox, kps)
        self.assertIsNone(guard._check_quality(sharp, good))
        self.assertEqual(guard._check_quality(blur, good), "CAPTURE_QUALITY_FAILED")
        self.assertEqual(guard._check_quality(dark, good), "CAPTURE_QUALITY_FAILED")
        turned_kps = np.array([[60, 70], [100, 70], [130, 80], [65, 110], [95, 110]], dtype=np.float32)
        self.assertEqual(
            guard._check_quality(sharp, FaceSample(good.embedding, bbox, turned_kps)),
            "CAPTURE_QUALITY_FAILED",
        )

    def _identify_client(self, *, auto_approve=True, guard=None):
        return TestClient(create_app(
            db_path=Path(self.temp.name) / "identify.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=guard or FakeGuard(),
            auto_approve=auto_approve,
        ))

    def test_delete_profile_removes_template_and_stops_identification(self):
        client = self._identify_client(auto_approve=True)
        client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 60, "user_id": 61, "frames": [jpeg_data_url(4)],
                "consent": True, "enrolled_by": "employee@example.test", "auto_approve": True,
            },
        )
        deleted = client.delete("/internal/v1/profiles/60", headers=self.headers)
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(client.delete("/internal/v1/profiles/60", headers=self.headers).status_code, 404)
        identified = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(4)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(identified.json()["identified"], False)
        client.close()

    def test_single_frame_enrollment_auto_approves_and_identifies(self):
        client = self._identify_client(auto_approve=True)
        enrolled = client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 42,
                "user_id": 43,
                "frames": [jpeg_data_url(5)],
                "consent": True,
                "enrolled_by": "kiosk-scan",
                "auto_approve": True,
            },
        )
        self.assertEqual(enrolled.status_code, 200)
        self.assertEqual(enrolled.json()["status"], "approved")
        identified = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(5)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(identified.json(), {"identified": True, "employee_id": 42, "code": "FACE_IDENTIFIED"})
        client.close()

    def test_identify_finds_matching_employee_without_being_told_who_it_is(self):
        client = self._identify_client()
        for employee_id, user_id, marker in ((10, 20, 1), (11, 21, 2)):
            enrolled = client.post(
                "/internal/v1/enroll",
                headers=self.headers,
                json={
                    "employee_id": employee_id,
                    "user_id": user_id,
                    "frames": [jpeg_data_url(marker)] * 3,
                    "consent": True,
                    "enrolled_by": "employee@example.test",
                    "auto_approve": True,
                },
            )
            self.assertEqual(enrolled.json()["status"], "approved")
        result = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(2)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), {"identified": True, "employee_id": 11, "code": "FACE_IDENTIFIED"})
        self.assertNotIn("score", result.json())
        client.close()

    def test_identify_rejects_unknown_face_and_spoofed_frames(self):
        client = self._identify_client(guard=FakeGuard())
        client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        unknown = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(7)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(unknown.json(), {"identified": False, "code": "FACE_NOT_IDENTIFIED"})
        client.close()

        spoof_client = self._identify_client(guard=FakeGuard("LIVENESS_CHECK_FAILED"))
        spoof_client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        spoof = spoof_client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(spoof.json(), {"identified": False, "code": "FACE_NOT_IDENTIFIED"})
        spoof_client.close()

    def test_identify_fails_closed_when_model_unavailable(self):
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "identify-missing.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            guard=FakeGuard(),
        ))
        with patch("app._load_local_engine", side_effect=ModelUnavailable("missing model")):
            response = client.post(
                "/internal/v1/identify",
                headers=self.headers,
                json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-1"},
            )
        client.close()
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"]["code"], "FACE_SERVICE_UNAVAILABLE")

    def test_identify_failure_limit_is_client_scoped(self):
        client = self._identify_client()
        client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 10,
                "user_id": 20,
                "frames": [jpeg_data_url(1)] * 3,
                "consent": True,
                "enrolled_by": "employee@example.test",
                "auto_approve": True,
            },
        )
        from app import IDENTIFY_FAILURE_LIMIT
        for _ in range(IDENTIFY_FAILURE_LIMIT):
            failed = client.post(
                "/internal/v1/identify",
                headers=self.headers,
                json={"frames": [jpeg_data_url(7)] * 3, "client_key": "kiosk-1"},
            )
            self.assertEqual(failed.json()["identified"], False)
        blocked = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-1"},
        )
        self.assertEqual(blocked.status_code, 429)
        self.assertEqual(blocked.json()["detail"]["code"], "FACE_TEMPORARILY_BLOCKED")
        other = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-2"},
        )
        self.assertEqual(other.json()["identified"], True)
        client.close()

    def test_identify_idle_frames_and_quality_failures_do_not_lock_out_kiosk(self):
        from app import IDENTIFY_FAILURE_LIMIT

        class EmptyAwareEngine(FakeEngine):
            def analyze(self, image):
                if int(image[0, 0, 2]) == 0:
                    return []
                return super().analyze(image)

        class SwitchGuard(FakeGuard):
            def __init__(self):
                super().__init__(None)
                self.reject = None

            def check(self, image, sample):
                if self.reject:
                    raise CaptureRejected(self.reject)

        guard = SwitchGuard()
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "identify-idle.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=EmptyAwareEngine(),
            guard=guard,
            auto_approve=True,
        ))
        client.post(
            "/internal/v1/enroll",
            headers=self.headers,
            json={
                "employee_id": 30, "user_id": 31, "frames": [jpeg_data_url(1)],
                "consent": True, "enrolled_by": "employee@example.test", "auto_approve": True,
            },
        )
        # Empty frames (no face) from an idle kiosk must not count toward lockout.
        for _ in range(IDENTIFY_FAILURE_LIMIT + 5):
            idle = client.post(
                "/internal/v1/identify",
                headers=self.headers,
                json={"frames": [jpeg_data_url(0)] * 3, "client_key": "kiosk-idle"},
            )
            self.assertEqual(idle.status_code, 200)
            self.assertEqual(idle.json(), {"identified": False, "code": "FACE_NOT_IDENTIFIED"})
        # Blurry / low-quality frames must not count either.
        guard.reject = "CAPTURE_QUALITY_FAILED"
        for _ in range(IDENTIFY_FAILURE_LIMIT + 5):
            blurry = client.post(
                "/internal/v1/identify",
                headers=self.headers,
                json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-idle"},
            )
            self.assertEqual(blurry.status_code, 200)
        guard.reject = None
        still_ok = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-idle"},
        )
        self.assertEqual(still_ok.json(), {"identified": True, "employee_id": 30, "code": "FACE_IDENTIFIED"})
        # Spoof attempts still count and lock the client key.
        guard.reject = "LIVENESS_CHECK_FAILED"
        for _ in range(IDENTIFY_FAILURE_LIMIT):
            spoof = client.post(
                "/internal/v1/identify",
                headers=self.headers,
                json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-spoof"},
            )
            self.assertEqual(spoof.json()["identified"], False)
        blocked = client.post(
            "/internal/v1/identify",
            headers=self.headers,
            json={"frames": [jpeg_data_url(1)] * 3, "client_key": "kiosk-spoof"},
        )
        self.assertEqual(blocked.status_code, 429)
        self.assertEqual(blocked.json()["detail"]["code"], "FACE_TEMPORARILY_BLOCKED")
        client.close()

    def test_presence_reports_face_without_embedding_or_lockout(self):
        unauthorized = self.client.post("/internal/v1/presence", json={"frame": jpeg_data_url(1)})
        self.assertEqual(unauthorized.status_code, 401)

        present = self.client.post(
            "/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(1)},
        )
        self.assertEqual(present.status_code, 200)
        self.assertEqual(present.json(), {"face": True, "count": 1})

        invalid = self.client.post(
            "/internal/v1/presence", headers=self.headers, json={"frame": "not-a-frame"},
        )
        self.assertEqual(invalid.status_code, 200)
        self.assertEqual(invalid.json(), {"face": False, "count": 0})

        # Presence never calls the capture guard and never counts toward identify's soft brake.
        guard = FakeGuard(reject_code="LIVENESS_CHECK_FAILED")
        from app import VERIFY_FAILURE_LIMIT
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "presence.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=FakeEngine(),
            guard=guard,
            auto_approve=True,
        ))
        for _ in range(VERIFY_FAILURE_LIMIT + 5):
            response = client.post(
                "/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(1)},
            )
            self.assertEqual(response.json(), {"face": True, "count": 1})
        self.assertEqual(guard.checked, 0)
        client.close()

    def test_presence_uses_detector_only_when_engine_supports_it(self):
        class DetectOnlyEngine(FakeEngine):
            def __init__(self):
                self.detect_calls = 0
                self.analyze_calls = 0

            def detect(self, image):
                self.detect_calls += 1
                return 0 if int(image[0, 0, 2]) == 0 else 1

            def analyze(self, image):
                self.analyze_calls += 1
                return super().analyze(image)

        engine = DetectOnlyEngine()
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "presence-detect.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=engine,
            guard=FakeGuard(),
            auto_approve=True,
        ))
        empty = client.post("/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(0)})
        found = client.post("/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(1)})
        self.assertEqual(empty.json(), {"face": False, "count": 0})
        self.assertEqual(found.json(), {"face": True, "count": 1})
        self.assertEqual(engine.detect_calls, 2)
        self.assertEqual(engine.analyze_calls, 0)
        client.close()

    def test_presence_uses_guide_when_engine_provides_posture_hints(self):
        class GuideEngine(FakeEngine):
            def guide(self, image):
                if int(image[0, 0, 2]) == 0:
                    return {"face": False, "count": 0, "ready": False, "hint_code": "NO_FACE", "hint": "Đưa khuôn mặt vào"}
                return {"face": True, "count": 1, "ready": False, "hint_code": "LOOK_STRAIGHT",
                        "hint": "Thẳng mặt, mắt nhìn thẳng vào màn hình"}

        engine = GuideEngine()
        client = TestClient(create_app(
            db_path=Path(self.temp.name) / "presence-guide.db",
            encryption_key=b"k" * 32,
            internal_token=TOKEN,
            engine=engine,
            guard=FakeGuard(),
            auto_approve=True,
        ))
        found = client.post("/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(1)}).json()
        empty = client.post("/internal/v1/presence", headers=self.headers, json={"frame": jpeg_data_url(0)}).json()
        self.assertEqual(found["hint_code"], "LOOK_STRAIGHT")
        self.assertFalse(found["ready"])
        self.assertIn("màn hình", found["hint"])
        self.assertEqual(empty["hint_code"], "NO_FACE")
        client.close()


if __name__ == "__main__":
    unittest.main()
