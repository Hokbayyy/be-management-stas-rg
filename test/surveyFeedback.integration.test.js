const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const enabled = process.env.RUN_SURVEY_FEEDBACK_TESTS === "true";
test("Survey Feedback with isolated PostgreSQL", { skip: !enabled }, async t => {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(new URL(process.env.DATABASE_URL).pathname, "/stas_survey_test");
  const { pool } = require("../db/pool");
  const sql = (text, params) => pool.query(text, params);
  const schema = "survey_" + randomUUID().replaceAll("-", "");
  pool.options.options = "-c search_path=" + schema;
  assert.equal((await sql("SELECT current_database() AS db")).rows[0].db, "stas_survey_test");
  await sql("CREATE SCHEMA " + schema);
  t.after(async () => {
    await sql("DROP SCHEMA " + schema + " CASCADE");
    await pool.end();
  });
  assert.equal((await sql("SELECT current_schema() AS s")).rows[0].s, schema);
  const migrate = async file => sql(await fs.readFile(path.join(__dirname, "../db", file), "utf8"));
  await migrate("schema.sql");
  await migrate("migrations/044_lab_feedback_surveys.sql");
  await sql(`
    INSERT INTO users(id,name,initials,role) VALUES
      ('op','Moderator','M','operator'),('alice','Ayu','A','mahasiswa'),
      ('bob','Budi','B','mahasiswa'),('intern','Dian','D','mahasiswa');
    INSERT INTO students(id,user_id,nim,status,tipe) VALUES
      ('sa','alice','123456','Aktif','Riset'),('sb','bob','234567','Aktif','Riset'),
      ('si','intern','345678','Aktif','Magang');
    INSERT INTO lab_surveys(id,title,start_date,end_date) VALUES ('legacy','Lama',CURRENT_DATE,CURRENT_DATE);
    INSERT INTO lab_survey_questions(id,survey_id,question_type,title) VALUES ('qold','legacy','PARAGRAPH','Old');
    INSERT INTO lab_survey_submissions(id,survey_id,student_id,user_id) VALUES ('old','legacy','sa','alice');
    INSERT INTO lab_survey_answers(id,submission_id,question_id,answer_text) VALUES ('old','old','qold','Private');
  `);
  await migrate("migrations/050_survey_feedback.sql");
  await migrate("migrations/050_survey_feedback.sql");
  const router = require("../routes/api/surveys");
  function call(method, url, user, body, role = user === "op" ? "operator" : "mahasiswa") {
    const query = Object.fromEntries(new URL(url, "http://localhost").searchParams);
    return new Promise((resolve, reject) => {
      const res = {
        code: 200,
        setHeader(k, v) { if (k === "Cache-Control") this.cache = v; },
        status(code) { this.code = code; return this; },
        json(value) { resolve({ code: this.code, data: JSON.parse(JSON.stringify(value)), cache: this.cache }); },
        send(value) { this.json(value); }
      };
      router.handle({ method, url, authUser: user && { id: user, role }, query, body }, res, err => {
        if (err?.status || err?.statusCode) res.status(err.status || err.statusCode).json({ message: err.message });
        else reject(err || new Error("Unmatched route " + url));
      });
    });
  }
  const get = (url, user = "op") => call("GET", url, user);
  const feed = (user, scope = "published") => get("/feedback?scope=" + scope, user);
  const feedback = { title: "Keluhan", questionType: "FEEDBACK", category: "FACILITY", isRequired: true };
  const base = {
    title: "Evaluasi", startDate: "2020-01-01", endDate: "2099-12-31", targetAudience: "RISET_ONLY",
    questions: [feedback]
  };
  async function open(extra = {}) {
    const result = await call("POST", "/", "op", { ...base, ...extra });
    assert.equal(result.code, 201);
    const url = "/" + result.data.id;
    assert.equal((await call("PATCH", url + "/status", "op", { status: "OPEN" })).code, 200);
    return url;
  }
  const submit = (url, user, answers) => call("POST", url + "/submit", user, { answers });
  const legacy = ["SHORT_TEXT", "PARAGRAPH", "MULTIPLE_CHOICE", "CHECKBOX", "LINEAR_SCALE", "DROPDOWN"];
  const url = await open({ questions: [
    feedback, { ...feedback, title: "Kedua" }, { ...feedback, title: "Kosong", isRequired: false },
    ...legacy.map(questionType => ({ questionType, title: questionType, options: ["OK"] }))
  ] });
  const questions = (await get(url + "/form", "alice")).data.questions;
  const [first, second, empty] = questions;
  const answers = [
    { questionId: first.id, answerText: "  AC rusak  ", allowName: true, answerOptions: [] },
    { questionId: second.id, answerText: "Lampu rusak" },
    { questionId: empty.id, answerText: "  " },
    ...questions.slice(3).map(q => ({ questionId: q.id, ...(q.questionType === "CHECKBOX"
      ? { answerOptions: ["OK"] } : { answerText: q.questionType === "LINEAR_SCALE" ? "4" : "OK" }) }))
  ];
  const admin = url + "/feedback";
  const patch = (id, body, user = "op") => call("PATCH", admin + "/" + id, user, body);

  await t.test("migration, roles, target, dates and validation", async () => {
    assert.deepEqual((await get("/legacy/feedback")).data, []);
    assert.equal(first.questionType, "FEEDBACK");
    assert.equal((await get("/feedback?scope=mine", null)).code, 401);
    assert.equal((await feed("op")).code, 403);
    assert.equal((await feed("alice","other")).code, 400);
    for (const endpoint of ["results", "export", "feedback", "submissions"]) {
      assert.equal((await get(url + "/" + endpoint,"alice")).code, 403);
    }
    assert.equal((await get(url + "/form","intern")).code, 403);
    assert.equal((await submit(url,"intern",answers)).code,403);
    for (const dates of [{ startDate: "2098-01-01" }, { endDate: "2021-01-01" }]) {
      assert.equal((await submit(await open(dates),"alice",answers)).code,403);
    }
    await sql("UPDATE students SET status='Cuti' WHERE id='sa'");
    assert.equal((await submit(url,"alice",answers)).code,403);
    await sql("UPDATE students SET status='Aktif' WHERE id='sa'");
    assert.equal((await call("POST","/","op",{ ...base, questions: [{ questionType: "WRONG" }] })).code,400);
    for (const bad of [{ answerText: " " }, { answerText: 7 }, { answerOptions: ["X"] },
      { answerText: "x".repeat(5001) }, { allowName: "true" }, { showName: true }, { questionId: "qold" }]) {
      assert.equal((await submit(url,"alice",[{ ...answers[0], ...bad },...answers.slice(1)])).code,400);
    }
    assert.equal((await submit(url,"alice",[...answers,answers[0]])).code,400);
    assert.equal((await submit(url,"alice",answers.slice(1))).code,400);
    const stats = (await get(url + "/results")).data;
    assert.equal(stats.questions[0].totalResponses,0);
    assert.deepEqual(stats.questions.slice(3).map(q => q.questionType),legacy);
  });

  await t.test("feedback insertion failure rolls back submission and answers", async () => {
    await sql("ALTER TABLE lab_survey_feedback ADD CONSTRAINT simulate_failure CHECK (NOT allow_name)");
    try {
      await assert.rejects(submit(url,"alice",answers),{ constraint: "simulate_failure" });
      assert.equal((await sql("SELECT COUNT(*)::int AS n FROM lab_survey_submissions WHERE survey_id=$1",
        [url.slice(1)])).rows[0].n,0);
      assert.equal((await sql("SELECT COUNT(*)::int AS n FROM lab_survey_answers")).rows[0].n,1);
    } finally {
      await sql("ALTER TABLE lab_survey_feedback DROP CONSTRAINT simulate_failure");
    }
  });

  await t.test("atomic once-only submission, protected edits and aggregate-only results", async () => {
    const race = await Promise.all([submit(url,"alice",answers),submit(url,"alice",answers)]);
    assert.deepEqual(race.map(r => r.code).sort(),[201,409]);
    const items = (await get(admin)).data;
    assert.equal(items.length,2);
    assert.equal(items.find(x => x.text === "AC rusak").allowName,true);
    assert.equal(items.find(x => x.text === "Lampu rusak").allowName,false);
    assert.ok(items.every(x => x.visibility === "PENDING" && !x.showName && x.version === 1 && x.reply === null));
    assert.equal((await call("PUT",url,"op",{ questions: [{ ...first,questionType: "PARAGRAPH" }] })).code,409);
    assert.equal((await call("PUT",url,"op",{ questions: [{ id:first.id,title:"Keluhan baru" }] })).code,200);
    assert.equal((await get(admin)).data.length,2);
    const result = (await get(url + "/results")).data;
    assert.equal(result.kpis.labSatisfactionIndex,4);
    assert.deepEqual(result.questions.slice(0,3).map(q => q.totalResponses),[1,1,0]);
    assert.deepEqual(Object.keys(result.questions[0]).sort(),["category","id","questionType","title","totalResponses"]);
    assert.doesNotMatch(JSON.stringify(result),/rusak/);
    const csv = (await get(url + "/export")).data;
    assert.match(csv,/OK/);
    assert.doesNotMatch(csv,/rusak/);
  });

  await t.test("private reply, explicit publication, consent, conflict, hide, closed history and audit", async () => {
    const list = (await call("GET",admin,"op",null,"admin")).data;
    const a = list.find(x => x.allowName);
    const b = list.find(x => !x.allowName);
    const mine = await feed("alice","mine");
    assert.equal(mine.cache,"private, no-store");
    assert.equal(mine.data.length,2);
    assert.ok(mine.data.every(x => x.isMine && !x.showName && x.displayName === null));
    assert.deepEqual((await feed("bob","mine")).data,[]);
    assert.deepEqual((await feed("alice")).data,[]);
    assert.equal((await patch(a.id,{ version:1,reply:"x" },"alice")).code,403);
    assert.equal((await call("PATCH","/legacy/feedback/"+a.id,"op",{ version:1,reply:"x" })).code,404);
    for (const bad of [{ allowName:true },{ text:"x" },{ studentId:"sa" },{ version:"1",reply:"x" },
      { visibility:"BAD" },{ showName:true },{ reply:5 },{ visibility:"PUBLISHED",showName:true }]) {
      assert.equal((await patch(b.id,{version:1,...bad})).code,400);
    }
    const privateReply = await patch(a.id,{version:1,reply:"  Teknisi  "});
    assert.equal(privateReply.data.visibility,"PENDING");
    assert.equal((await feed("alice","mine")).data.find(x => x.id === a.id).reply,"Teknisi");
    assert.deepEqual((await feed("bob")).data,[]);
    const published = await patch(b.id,{version:1,visibility:"PUBLISHED"});
    assert.equal(published.data.reply,null);
    assert.equal((await get(admin)).data[0].id,a.id);
    const publicList = await feed("bob");
    assert.equal(publicList.cache,"private, no-store");
    assert.deepEqual(publicList.data,[{id:b.id,surveyTitle:"Evaluasi",questionTitle:"Kedua",text:"Lampu rusak",
      reply:null,visibility:"PUBLISHED",isMine:false,showName:false,displayName:null}]);
    assert.equal((await feed("alice")).data[0].isMine,true);
    assert.deepEqual((await feed("intern")).data,[]);
    const publish = () => patch(a.id,{version:2,visibility:"PUBLISHED",showName:true});
    assert.deepEqual((await Promise.all([publish(),publish()])).map(r => r.code).sort(),[200,409]);
    const named = (await feed("bob")).data.find(x => x.id === a.id);
    assert.equal(named.displayName,"Ayu");
    assert.equal(named.reply,"Teknisi");
    assert.equal((await patch(a.id,{version:3,reply:"Edit"})).data.reply,"Edit");
    assert.equal((await patch(a.id,{version:4,reply:null})).data.reply,null);
    assert.equal((await patch(a.id,{version:5,visibility:"HIDDEN"})).data.showName,false);
    await call("PATCH",url+"/status","op",{status:"CLOSED"});
    assert.equal((await submit(url,"bob",answers)).code,403);
    assert.equal((await feed("bob")).data.length,1);
    assert.equal((await feed("alice","mine")).data.length,2);
    const audit = await sql("SELECT detail FROM audit_logs WHERE target='Survey Feedback'");
    assert.equal(audit.rows.length,6);
    assert.doesNotMatch(JSON.stringify(audit.rows),/rusak|Teknisi|Edit/);
  });

  await t.test("anonymous Magang survey, mandatory deadline and raw JSON privacy", async () => {
    const other = await open({targetAudience:"MAGANG_ONLY",isAnonymous:true,postDeadlinePolicy:"BLOCK_ACCESS",
      endDate:"2021-01-01",enforcementType:"MANDATORY_REDIRECT"});
    const q = (await get(other+"/form","intern")).data.questions[0];
    const locked = await call("POST",other+"/enforce-locks","op");
    assert.equal(locked.data.totalLocked,1);
    const lockQuery = "SELECT active FROM student_access_locks WHERE student_id='si' AND reason='SURVEY_UNFULFILLED'";
    assert.equal((await sql(lockQuery)).rows[0].active,true);
    assert.equal((await submit(other,"intern",[{questionId:q.id,answerText:"Meja",allowName:true}])).code,201);
    assert.equal((await sql(lockQuery)).rows[0].active,false);
    const [item] = (await get(other+"/feedback")).data;
    assert.equal(item.allowName,false);
    assert.equal((await call("PUT",other,"op",{isAnonymous:false})).code,409);
    const endpoint = other+"/feedback/"+item.id;
    assert.equal((await call("PATCH",endpoint,"op",{version:1,visibility:"PUBLISHED",showName:true})).code,400);
    assert.equal((await call("PATCH",endpoint,"op",{version:1,visibility:"PUBLISHED"})).code,200);
    const raw = (await feed("intern")).data;
    assert.equal(raw.length,1);
    assert.doesNotMatch(JSON.stringify(raw),/Dian|345678|intern|Responden|studentId|userId|submissionId|answerId|createdAt|submittedAt|email|avatar|nim/i);
    assert.equal((await feed("bob")).data.length,1);
  });
});
