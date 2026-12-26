const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { extractRole } = require("../../utils/roleGuard");
const {
  areStudentAccessLocksEnabled,
  getActiveLockForStudent,
  getPicketSubmissionLockDebugSnapshot,
  listAccessLocks,
  mapAccessLockRow,
  createStudentAccessLocks,
  ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING,
  unlockAccessLock
} = require("../../utils/studentAccessLocks");
const { getSettingsAsync } = require("../../config/systemSettingsStore");
const { requireSafeId } = require("../../utils/securityValidation");
const { resolvePhotoUrl } = require("../../utils/photoUrl");

const router = express.Router();

router.get(
  "/me",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "mahasiswa") {
      return res.status(403).json({ message: "Endpoint lock saya hanya untuk mahasiswa." });
    }

    const userId = req.authUser?.id;
    if (!userId) {
      return res.status(401).json({ message: "Autentikasi diperlukan." });
    }

    const settings = await getSettingsAsync();
    const accessLocksEnabled = areStudentAccessLocksEnabled(settings);
    const lock = await getActiveLockForStudent(userId);
    if (!lock) {
      return res.json({
        id: null,
        accessLocked: false,
        locked: false,
        active: false,
        status: "UNLOCKED",
        accessLocksEnabled,
        reason: null,
        lock_reason: null,
        reasonLabel: null,
        reasonDetail: null,
        message: null,
        date: null,
        reference_date: null
      });
    }

    const mapped = mapAccessLockRow(lock);
    res.json({
      id: mapped.id,
      accessLocked: true,
      locked: true,
      active: true,
      status: "LOCKED",
      accessLocksEnabled,
      reason: mapped.reason,
      lock_reason: mapped.lock_reason,
      reasonLabel: mapped.reasonLabel,
      reasonDetail: mapped.reasonDetail,
      message: mapped.message,
      date: mapped.date,
      reference_date: mapped.reference_date
    });
  })
);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "operator") {
      return res.status(403).json({ message: "Daftar access lock hanya untuk operator." });
    }

    const rows = await listAccessLocks({ status: req.query.status, search: req.query.search || req.query.q });
    res.json(
      rows.map((row) => {
        const studentPhotoUrl = resolvePhotoUrl(req, row.studentPhotoUrl || row.student_photo_url);
        return {
          ...row,
          studentPhotoUrl,
          student_photo_url: studentPhotoUrl
        };
      })
    );
  })
);

router.get(
  "/debug/picket",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "operator") {
      return res.status(403).json({ message: "Debug access lock piket hanya untuk operator." });
    }

    const studentId = requireSafeId(req.query.studentId || req.query.student_id, "studentId");
    const date = req.query.date ? String(req.query.date).trim().slice(0, 10) : null;
    res.json(await getPicketSubmissionLockDebugSnapshot({ studentId, date }));
  })
);

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "operator") {
      return res.status(403).json({ message: "Membuat access lock hanya untuk operator." });
    }

    const studentId = requireSafeId(req.body?.studentId || req.body?.student_id, "studentId");
    const reason = String(req.body?.reason || "").trim();
    const date = String(req.body?.date || req.body?.lockDate || req.body?.lock_date || "")
      .trim()
      .slice(0, 10);

    if (reason !== ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING) {
      return res.status(400).json({
        message: "reason tidak didukung untuk endpoint ini. PICKET_SUBMISSION_INVALID hanya dibuat lewat review submission Bermasalah."
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ message: "date wajib format YYYY-MM-DD." });
    }

    const ids = await createStudentAccessLocks({
      studentIds: [studentId],
      date,
      reason
    });

    res.status(201).json({
      message: ids.length > 0 ? "Access lock berhasil dibuat." : "Access lock sudah aktif atau sudah ada.",
      ids,
      reason,
      studentId,
      date
    });
  })
);

router.patch(
  "/:id/unlock",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "operator") {
      return res.status(403).json({ message: "Unlock access lock hanya untuk operator." });
    }

    const id = requireSafeId(req.params.id, "id");
    const unlockedBy = req.authUser?.id || null;
    const lock = await unlockAccessLock({ id, unlockedBy });
    if (!lock) {
      return res.status(404).json({ message: "Access lock tidak ditemukan." });
    }

    res.json(lock);
  })
);

router.post(
  "/unlock",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "operator") {
      return res.status(403).json({ message: "Unlock access lock hanya untuk operator." });
    }

    const studentId = requireSafeId(req.body?.studentId || req.body?.student_id, "studentId");
    const unlockedBy = req.authUser?.id || null;
    const activeLock = await getActiveLockForStudent(studentId, { respectGlobalSetting: false });
    if (!activeLock) {
      return res.status(404).json({ message: "Access lock aktif tidak ditemukan." });
    }

    const lock = await unlockAccessLock({ id: activeLock.id, unlockedBy });
    if (!lock) {
      return res.status(404).json({ message: "Access lock tidak ditemukan." });
    }

    res.json(lock);
  })
);

module.exports = router;
