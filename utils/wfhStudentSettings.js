const db = require("../db/pool");
const { getJakartaMonthBounds } = require("./jakartaWeek");
const {
  buildWfhQuotaSummary,
  ensureWfhQuotaRequestsTable
} = require("./wfhQuotaBonus");

async function getWfhStudentSettings() {
  await ensureWfhQuotaRequestsTable();
  const monthBounds = getJakartaMonthBounds(new Date());
  const targetMonth = monthBounds.startDate.slice(0, 7);

  const result = await db.query(
    `
    SELECT
      s.id AS "studentId",
      s.nim,
      u.name AS "studentName",
      COALESCE(s.wfh_quota, 0)::int AS "baseWfhQuota",
      COALESCE(wfh_bonus.bonus_days, 0)::int AS "bonusWfhQuota",
      COALESCE(wfh_used.used_days, 0)::int AS "wfhUsed"
    FROM students s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(wqr.requested_days), 0)::int AS bonus_days
      FROM wfh_quota_requests wqr
      WHERE wqr.student_id = s.id
        AND wqr.target_month = $1
        AND wqr.status = 'Disetujui'
    ) wfh_bonus ON TRUE
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS used_days
      FROM leave_requests lr
      WHERE lr.student_id = s.id
        AND lr.jenis_pengajuan = 'wfh'
        AND lr.status = 'Disetujui'
        AND lr.counts_against_wfh_quota IS NOT FALSE
        AND lr.periode_start BETWEEN $2::date AND $3::date
    ) wfh_used ON TRUE
    WHERE s.tipe = 'Magang' AND s.status NOT IN ('Alumni', 'Mengundurkan Diri')
    ORDER BY u.name ASC
    LIMIT 1000
    `,
    [targetMonth, monthBounds.startDate, monthBounds.endDate]
  );

  return result.rows.map((row) => {
    const summary = buildWfhQuotaSummary({
      baseWfhQuota: row.baseWfhQuota,
      bonusWfhQuota: row.bonusWfhQuota,
      wfhUsed: row.wfhUsed
    });
    return {
      studentId: row.studentId,
      nim: row.nim,
      studentName: row.studentName,
      baseWfhQuota: summary.baseWfhQuota,
      manualWfhQuota: summary.baseWfhQuota,
      bonusWfhQuota: summary.bonusWfhQuota,
      effectiveWfhQuota: summary.effectiveWfhQuota,
      wfhQuota: summary.wfhQuota,
      wfhUsed: summary.wfhUsed,
      wfhRemaining: summary.wfhRemaining,
      targetMonth,
      hasSetting: true
    };
  });
}

async function getDistinctStudents() {
  const result = await db.query(`
    SELECT
      s.nim,
      u.name AS "studentName"
    FROM students s
    JOIN users u ON u.id = s.user_id
    WHERE s.tipe = 'Magang' AND s.status NOT IN ('Alumni', 'Mengundurkan Diri')
    ORDER BY u.name ASC
    LIMIT 1000
  `);

  return result.rows;
}

async function saveWfhStudentSettings(items) {
  if (!Array.isArray(items)) {
    return getWfhStudentSettings();
  }

  try {
    for (const item of items) {
      const nim = String(item.nim || "").trim();
      const rawBase = item.baseWfhQuota ?? item.manualWfhQuota ?? item.wfhQuota;
      const baseWfhQuota = Math.max(0, Math.floor(Number(rawBase) || 0));

      if (!nim) continue;

      const result = await db.query(
        `
        UPDATE students
        SET wfh_quota = $2
        WHERE nim::text = $1
        `,
        [nim, baseWfhQuota]
      );

      if (result.rowCount === 0) {
        console.warn("[WFH SETTINGS] NIM tidak ditemukan:", nim);
      }
    }

    return getWfhStudentSettings();
  } catch (err) {
    console.error("[WFH SETTINGS] Error save:", err);
    throw err;
  }
}

module.exports = {
  getWfhStudentSettings,
  getDistinctStudents,
  saveWfhStudentSettings
};
