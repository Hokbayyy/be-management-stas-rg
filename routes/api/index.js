const express = require("express");

const healthRouter = require("./health");
const authRouter = require("./auth");
const studentsRouter = require("./students");
const operatorsRouter = require("./operators");
const lecturersRouter = require("./lecturers");
const researchRouter = require("./research");
const logbooksRouter = require("./logbooks");
const leaveRequestsRouter = require("./leaveRequests");
const letterRequestsRouter = require("./letterRequests");
const letterDatabaseRouter = require("./letterDatabase");
const letterCategoriesRouter = require("./letterCategories");
const certificatesRouter = require("./certificates");
const auditLogsRouter = require("./auditLogs");
const dashboardRouter = require("./dashboard");
const attendanceRouter = require("./attendance");
const draftReportsRouter = require("./draftReports");
const draftReportTypesRouter = require("./draftReportTypes");
const profileRouter = require("./profile");
const systemSettingsRouter = require("./systemSettings");
const wfhSettingsRouter = require("./wfhSettings");
const wfhQuotaRequestsRouter = require("./wfhQuotaRequests");
const exportsRouter = require("./exports");
const notificationsRouter = require("./notifications");
const cleanupRouter = require("./cleanup");
const monitoringRouter = require("./monitoring");
const withdrawalRequestsRouter = require("./withdrawalRequests");
const studentAccessLocksRouter = require("./studentAccessLocks");
const userUiStateRouter = require("./userUiState");
const activitiesRouter = require("./activities");
const picketRouter = require("./picket");
const graduationSubmissionsRouter = require("./graduationSubmissions");
const documentCenterRouter = require("./documentCenter");
const reactivationsRouter = require("./reactivations");
const evaluationsRouter = require("./evaluations");
const surveysRouter = require("./surveys");
const rbacRouter = require("./rbac");
const adminEventsRouter = require("./adminEvents");
const { createEventPortalUserRouter } = require("./eventPortalUserRoutes");
const supportTicketsRouter = require("./supportTickets");
const eventPortalDocsRouter = require("./eventPortalDocs");
const { requireRoleStrict } = require("../../utils/roleGuard");

const router = express.Router();

const requireStudentsOperatorOrDosen = requireRoleStrict(["operator", "dosen"]);
const STUDENT_OWN_DOCUMENT_UPLOAD_PATH = /^\/[^/]+\/documents\/[^/]+\/?$/;
const STUDENT_OWN_RBAC_PATH = /^\/[^/]+\/(role-assignments|effective-permissions)\/?$/;

function requireStudentsAccess(req, res, next) {
  const role = String(req.authUser?.role || "").trim().toLowerCase();
  const isOwnDocumentUpload = req.method === "PUT" && STUDENT_OWN_DOCUMENT_UPLOAD_PATH.test(req.path || "");
  const isStudentRbacPath = req.method === "GET" && STUDENT_OWN_RBAC_PATH.test(req.path || "");

  if (role === "mahasiswa" && (isOwnDocumentUpload || isStudentRbacPath)) {
    return next();
  }

  return requireStudentsOperatorOrDosen(req, res, next);
}

router.use("/health", healthRouter);
router.use("/auth", authRouter);
router.use("/rbac", rbacRouter);

// Role internal lab (bukan akun "external" hasil registrasi publik event portal).
const requireInternalRole = requireRoleStrict(["operator", "admin", "dosen", "mahasiswa"]);

router.use("/students", requireStudentsAccess, studentsRouter);
router.use("/operators", operatorsRouter);
router.use("/lecturers", requireRoleStrict(["operator", "dosen"]), lecturersRouter);
router.use("/research", requireInternalRole, researchRouter);
router.use("/logbooks", requireRoleStrict(["operator", "admin", "dosen", "mahasiswa"]), logbooksRouter);
router.use("/leave-requests", requireRoleStrict(["operator", "mahasiswa", "dosen"]), leaveRequestsRouter);
router.use("/letter-requests", requireRoleStrict(["operator", "admin", "dosen", "mahasiswa"]), letterRequestsRouter);
router.use("/lecturer-letter-requests", requireRoleStrict(["operator", "admin", "dosen", "mahasiswa"]), letterRequestsRouter);
router.use("/letter-database", letterDatabaseRouter);
router.use("/letter-categories", requireRoleStrict(["operator", "mahasiswa", "dosen"]), letterCategoriesRouter);
router.use("/certificates", certificatesRouter);
router.use("/audit-logs", requireRoleStrict(["operator"]), auditLogsRouter);
router.use("/dashboard", dashboardRouter);
router.use("/attendance", attendanceRouter);
router.use("/draft-reports", requireRoleStrict(["operator", "admin", "dosen", "mahasiswa"]), draftReportsRouter);
router.use("/draft-report-types", requireRoleStrict(["operator", "mahasiswa", "dosen"]), draftReportTypesRouter);
router.use("/profile", profileRouter);
router.use("/notifications", notificationsRouter);
router.use("/system-settings", systemSettingsRouter);
router.use("/wfh-settings", requireRoleStrict(["operator"]), wfhSettingsRouter);
router.use(
  "/wfh-quota-requests",
  requireRoleStrict(["mahasiswa", "operator", "admin"]),
  wfhQuotaRequestsRouter
);
router.use("/student-access-locks", studentAccessLocksRouter);
router.use("/user-ui-state", userUiStateRouter);
router.use("/exports", requireRoleStrict(["operator"]), exportsRouter);
router.use("/cleanup", requireRoleStrict(["operator"]), cleanupRouter);
router.use("/monitoring", requireRoleStrict(["operator"]), monitoringRouter);
router.use("/withdrawal-requests", requireRoleStrict(["operator", "mahasiswa", "dosen"]), withdrawalRequestsRouter);
router.use("/activities", requireRoleStrict(["operator"]), activitiesRouter);
router.use("/picket", requireRoleStrict(["operator", "admin", "mahasiswa"]), picketRouter);
router.use("/graduation-submissions", requireRoleStrict(["mahasiswa", "operator", "admin", "dosen"]), graduationSubmissionsRouter);
router.use("/reactivations", requireRoleStrict(["mahasiswa", "operator", "admin"]), reactivationsRouter);
router.use("/document-center", documentCenterRouter);
router.use("/evaluations", requireInternalRole, evaluationsRouter);
router.use("/surveys", surveysRouter);

// STAS-RG Event Portal routes
router.use("/admin/events", adminEventsRouter);
router.use("/participant/events", createEventPortalUserRouter({ mode: "participant" }));
router.use("/internal/events", createEventPortalUserRouter({ mode: "internal" }));
router.use("/support", supportTicketsRouter);
router.use("/docs/event-portal", eventPortalDocsRouter);

module.exports = router;
