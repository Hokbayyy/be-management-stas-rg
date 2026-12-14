const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { extractRole, requireRoleStrict } = require("../../utils/roleGuard");
const {
  listWfhQuotaRequests,
  createWfhQuotaRequest,
  updatePendingWfhQuotaRequest,
  reviewWfhQuotaRequest,
  deleteWfhQuotaRequest
} = require("../../utils/wfhQuotaRequests");

const router = express.Router();

router.get(
  "/",
  requireRoleStrict(["operator", "mahasiswa"]),
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    const status = req.query?.status ? String(req.query.status).trim() : null;
    const studentId = req.query?.studentId ? String(req.query.studentId).trim() : null;
    const items = await listWfhQuotaRequests({
      role,
      requesterUserId: req.authUser?.id,
      status,
      studentId
    });
    res.json(items);
  })
);

router.post(
  "/",
  requireRoleStrict(["mahasiswa"]),
  asyncHandler(async (req, res) => {
    const created = await createWfhQuotaRequest({
      requesterUserId: req.authUser?.id,
      body: req.body || {}
    });
    res.status(201).json({
      message: "Pengajuan penambahan jatah WFH berhasil dikirim.",
      data: created
    });
  })
);

router.put(
  "/:id",
  requireRoleStrict(["mahasiswa"]),
  asyncHandler(async (req, res) => {
    const updated = await updatePendingWfhQuotaRequest({
      id: req.params.id,
      requesterUserId: req.authUser?.id,
      body: req.body || {}
    });
    res.json({
      message: "Pengajuan penambahan jatah WFH berhasil diperbarui.",
      data: updated
    });
  })
);

router.patch(
  "/:id/status",
  requireRoleStrict(["operator"]),
  asyncHandler(async (req, res) => {
    const result = await reviewWfhQuotaRequest({
      id: req.params.id,
      reviewerUserId: req.authUser?.id,
      body: req.body || {}
    });
    res.json({
      message:
        result.status === "Disetujui"
          ? `Pengajuan penambahan WFH disetujui (+${result.requestedAdditionalDays} hari/bulan).`
          : "Pengajuan penambahan WFH ditolak.",
      data: result
    });
  })
);

router.delete(
  "/:id",
  requireRoleStrict(["mahasiswa", "operator"]),
  asyncHandler(async (req, res) => {
    const result = await deleteWfhQuotaRequest({
      id: req.params.id,
      requesterRole: extractRole(req),
      requesterUserId: req.authUser?.id
    });
    res.json(result);
  })
);

module.exports = router;
