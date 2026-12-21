const { randomUUID } = require("node:crypto");
const { pool } = require("../db/pool");
const { ensureSurveyTables, requireSurveyStudent, audienceFor, surveyError } = require("./surveyService");

const sources = `
  FROM lab_survey_feedback f
  JOIN lab_survey_answers a ON a.id = f.answer_id
  JOIN lab_survey_submissions sub ON sub.id = a.submission_id
  JOIN lab_surveys s ON s.id = sub.survey_id
  JOIN lab_survey_questions q ON q.id = a.question_id AND q.survey_id = s.id
    AND q.question_type = 'FEEDBACK'`;

async function studentFeedback(userId, scope) {
  if (!["mine", "published"].includes(scope)) throw surveyError(400, "Scope harus mine atau published.");
  await ensureSurveyTables();
  const student = await requireSurveyStudent(userId, pool);
  const nameVisible = "(f.visibility = 'PUBLISHED' AND NOT s.is_anonymous AND f.allow_name AND f.show_name)";
  const { rows } = await pool.query(`
    SELECT f.id, s.title AS "surveyTitle", q.title AS "questionTitle", a.answer_text AS text,
           f.reply, f.visibility, sub.user_id = $1 AS "isMine", ${nameVisible} AS "showName",
           CASE WHEN ${nameVisible} THEN u.name END AS "displayName"
    ${sources}
    JOIN users u ON u.id = sub.user_id
    WHERE ($2 = 'mine' AND sub.user_id = $1 AND sub.student_id = $3)
       OR ($2 = 'published' AND f.visibility = 'PUBLISHED' AND s.target_audience IN ('ALL', $4))
    ORDER BY f.created_at DESC, f.id
  `, [userId, scope, student.id, audienceFor(student.tipe)]);
  return rows;
}

const moderatorSelect = `
  SELECT f.id, q.title AS "questionTitle", a.answer_text AS text, f.reply, f.visibility,
         (f.allow_name AND NOT s.is_anonymous) AS "allowName",
         (f.show_name AND NOT s.is_anonymous) AS "showName", f.version
  ${sources}
  WHERE s.id = $1`;

async function moderatorFeedback(surveyId) {
  await ensureSurveyTables();
  const survey = await pool.query("SELECT id FROM lab_surveys WHERE id = $1", [surveyId]);
  if (!survey.rowCount) throw surveyError(404, "Survei tidak ditemukan.");
  const { rows } = await pool.query(`${moderatorSelect}
    ORDER BY (f.visibility = 'PENDING') DESC, f.created_at DESC, f.id`, [surveyId]);
  return rows;
}

function validatePatch(body) {
  const fields = ["version", "visibility", "reply", "showName"];
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      !Number.isSafeInteger(body.version) || body.version < 1 ||
      Object.keys(body).length < 2 || Object.keys(body).some(key => !fields.includes(key)) ||
      ("visibility" in body && !["PENDING", "PUBLISHED", "HIDDEN"].includes(body.visibility)) ||
      ("showName" in body && typeof body.showName !== "boolean") ||
      ("reply" in body && body.reply !== null &&
        (typeof body.reply !== "string" || body.reply.length > 5000 || body.reply.includes("\0")))) {
    throw surveyError(400, "Data moderasi tidak valid. Kirim version dan perubahan yang diizinkan.");
  }
}

async function moderateFeedback(surveyId, feedbackId, body, actorId) {
  validatePatch(body);
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(feedbackId)) {
    throw surveyError(404, "Keluhan tidak ditemukan.");
  }
  await ensureSurveyTables();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lookup = `${moderatorSelect} AND f.id = $2`;
    const ids = [surveyId, feedbackId];
    const { rows: [current] } = await client.query(lookup + " FOR SHARE OF s FOR UPDATE OF f", ids);
    if (!current) throw surveyError(404, "Keluhan tidak ditemukan.");
    if (current.version !== body.version) throw surveyError(409, "Versi berubah. Muat ulang keluhan.");

    const visibility = body.visibility ?? current.visibility;
    const showName = body.showName ?? (visibility === "PUBLISHED" && current.showName);
    if (showName && (!current.allowName || visibility !== "PUBLISHED")) {
      throw surveyError(400, "Nama hanya dapat ditampilkan dengan izin pada keluhan yang diterbitkan.");
    }
    const reply = "reply" in body ? body.reply?.trim() || null : current.reply;
    await client.query(`
      UPDATE lab_survey_feedback SET visibility = $2, show_name = $3, reply = $4,
        version = version + 1, moderated_by = $5, moderated_at = NOW()
      WHERE id = $1`, [feedbackId, visibility, showName, reply, actorId]);
    await client.query(`
      INSERT INTO audit_logs (id, user_id, user_role, action, target, detail)
      VALUES ($1, $2, 'Operator', 'Update', 'Survey Feedback', $3)`,
      [randomUUID(), actorId, { surveyId, feedbackId, version: current.version + 1,
        previousVisibility: current.visibility, visibility, showName, replyChanged: reply !== current.reply }]);
    const { rows: [updated] } = await client.query(lookup, ids);
    await client.query("COMMIT");
    return updated;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { studentFeedback, moderatorFeedback, moderateFeedback };
