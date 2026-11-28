import { createRequire } from "module";
import { withClient } from "./db.js";
import { listDbStudents } from "./students.js";

const require = createRequire(import.meta.url);
// Bundled with the API functions, so this also works in Vercel serverless.
const groups = require("../api/_data/groups.json") as { id: number; name: string; students: { sn: number; name: string; regNo: string }[] }[];
const topics = require("../api/_data/topics.json") as { id: number; title: string; subtopics: string[] }[];

const roleIds = new Set(["presenter", "research", "slides"]);

/** Hardcoded students plus students registered into the DB for this group. */
async function loadStudents(groupId: number, group: { students: { sn: number; name: string; regNo: string }[] }) {
  const dbStudents = (await listDbStudents())
    .filter((s) => s.groupId === groupId)
    .map((s) => ({ sn: s.studentSn, regNo: s.regNo, name: s.name }));
  return [...group.students, ...dbStudents];
}

function normalizeWhatsapp(raw: unknown): { error?: string; value: string | null } {
  const s = String(raw ?? "").trim();
  if (!s) return { value: null };
  if (!/^\+?[\d\s\-()]{7,20}$/.test(s)) return { error: "Invalid WhatsApp number." };
  const digits = s.replace(/[^\d]/g, "");
  if (digits.length < 7 || digits.length > 15) return { error: "Invalid WhatsApp number." };
  return { value: s.replace(/\s+/g, " ") };
}

type SelectionRow = { sn: number; sub: number | null; role: string | null };

/** Same role rules as the Vercel API: one presenter, balanced research/slides. */
function validateRoleAssignment(
  rows: SelectionRow[],
  studentSn: number,
  sub: number | null,
  role: string | null,
  names: Map<number, string>
): { error?: string } {
  if (sub == null || role == null) return {};
  const own = rows.find((r) => r.sn === studentSn);
  if (own && own.sub === sub && own.role === role) return {};

  if (role === "presenter") {
    const holder = rows.find((r) => r.sn !== studentSn && r.sub === sub && r.role === "presenter");
    if (holder) {
      return { error: `Subtopic ${sub + 1} already has a presenter (${names.get(holder.sn) ?? "another student"}).` };
    }
    return {};
  }

  if (role === "research" || role === "slides") {
    let research = 0;
    let slides = 0;
    for (const r of rows) {
      if (r.sn === studentSn || r.sub !== sub) continue;
      if (r.role === "research") research++;
      else if (r.role === "slides") slides++;
    }
    const imbalance = Math.abs(research - slides);
    const after = Math.abs(research + (role === "research" ? 1 : 0) - slides - (role === "slides" ? 1 : 0));
    if (after > 1 && after >= imbalance) {
      return { error: `Subtopic ${sub + 1} needs researchers and slide creators roughly even — pick the other role.` };
    }
  }
  return {};
}

export async function getGroupSelections(groupId: number) {
  const group = groups.find(g => g.id === groupId);
  const topic = topics.find(t => t.id === groupId);
  if (!group || !topic) return null;
  const students = await loadStudents(groupId, group);
  return withClient(async (c) => {
    const res = await c.query(
      "SELECT student_sn, subtopic_index, role_id, whatsapp FROM cpe417_group_selections WHERE group_id = $1",
      [groupId]
    );
    const bySn = new Map<number, { subtopicIndex: number | null; roleId: string | null; whatsapp: string | null }>();
    for (const row of res.rows) {
      const idx = row.subtopic_index == null ? null : Number(row.subtopic_index);
      bySn.set(Number(row.student_sn), {
        subtopicIndex: idx != null && idx >= 0 && idx < topic.subtopics.length ? idx : null,
        roleId: typeof row.role_id === "string" && roleIds.has(row.role_id) ? row.role_id : null,
        whatsapp: typeof row.whatsapp === "string" && row.whatsapp ? row.whatsapp : null,
      });
    }
    return students.map(s => ({
      ...bySn.get(s.sn) ?? { subtopicIndex: null, roleId: null, whatsapp: null },
      sn: s.sn,
    }));
  });
}

export async function setGroupSelection(
  groupId: number,
  studentSn: number,
  subtopicIndex: number | null,
  roleId: string | null,
  regNo?: string,
  whatsapp?: string
) {
  const group = groups.find(g => g.id === groupId);
  const topic = topics.find(t => t.id === groupId);
  if (!group || !topic) return { status: 404, body: { error: "Group not found." } };
  const students = await loadStudents(groupId, group);
  const regNoNorm = String(regNo || "").trim().toLowerCase();
  if (!regNoNorm) return { status: 401, body: { error: "Login required." } };
  const student = students.find(s => s.sn === studentSn);
  if (!student) return { status: 400, body: { error: "Student not found in this group." } };
  if (student.regNo.trim().toLowerCase() !== regNoNorm) {
    return { status: 403, body: { error: "You can only edit your own selection." } };
  }
  if (subtopicIndex != null && (!Number.isInteger(subtopicIndex) || subtopicIndex < 0 || subtopicIndex >= topic.subtopics.length)) {
    return { status: 400, body: { error: "Invalid subtopic." } };
  }
  if (roleId != null && !roleIds.has(roleId)) return { status: 400, body: { error: "Invalid role." } };
  const wa = normalizeWhatsapp(whatsapp);
  if (wa.error) return { status: 400, body: { error: wa.error } };

  const current = await withClient(async (c) =>
    (await c.query("SELECT student_sn, subtopic_index, role_id FROM cpe417_group_selections WHERE group_id = $1", [groupId])).rows
  );
  const currentRows: SelectionRow[] = current.map((r) => ({
    sn: Number(r.student_sn),
    sub: r.subtopic_index == null ? null : Number(r.subtopic_index),
    role: typeof r.role_id === "string" ? r.role_id : null,
  }));
  const names = new Map(students.map((s) => [s.sn, s.name] as const));
  const violation = validateRoleAssignment(currentRows, studentSn, subtopicIndex, roleId, names);
  if (violation.error) return { status: 409, body: { error: violation.error } };

  try {
    await withClient(async (c) => {
      await c.query(
        `INSERT INTO cpe417_group_selections (group_id, student_sn, subtopic_index, role_id, whatsapp, updated_at)
         VALUES ($1,$2,$3,$4,$5,NOW())
         ON CONFLICT (group_id, student_sn)
         DO UPDATE SET subtopic_index = EXCLUDED.subtopic_index, role_id = EXCLUDED.role_id, whatsapp = EXCLUDED.whatsapp, updated_at = NOW()`,
        [groupId, studentSn, subtopicIndex, roleId, wa.value]
      );
    });
  } catch (e: any) {
    if (e?.code === "23505" && roleId === "presenter") {
      return { status: 409, body: { error: `Subtopic ${subtopicIndex + 1} already has a presenter.` } };
    }
    throw e;
  }
  const selections = await getGroupSelections(groupId);
  return { status: 200, body: { selections } };
}
