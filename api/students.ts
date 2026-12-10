import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createRequire } from "module";
import { ensureSchema, withClient } from "./_db.js";

const require = createRequire(import.meta.url);

type Group = { id: number; name: string; students: { sn: number; name: string; regNo: string }[] };
type StudentRow = { regNo: string; name: string; groupId: number; studentSn: number };

let cache: { groups: Group[]; names: Record<string, string> } | null = null;

function loadData() {
  if (cache) return cache;
  // Literal requires keep these JSON files in the Vercel serverless bundle.
  cache = {
    groups: require("./_data/groups.json") as Group[],
    names: require("./_data/names.json") as Record<string, string>,
  };
  return cache;
}

const normalize = (v: string) => String(v || "").trim().toUpperCase().replace(/\s+/g, "");
const digits = (v: string) => v.replace(/\D/g, "");

/** Canonical reg no and name from the CPE411-derived name table. */
function resolveKnown(raw: string) {
  const { names } = loadData();
  const key = normalize(raw);
  if (names[key]) return { regNo: key, name: names[key] };
  const d = digits(key);
  const match = Object.keys(names).find((k) => digits(k) === d);
  return match ? { regNo: match, name: names[match] } : null;
}

function sessionFrom(row: StudentRow) {
  return { regNo: row.regNo, studentSn: row.studentSn, groupId: row.groupId, name: row.name };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    await ensureSchema();
    const { groups } = loadData();

    if (req.method === "GET") {
      const rows = await withClient(async (c) =>
        (await c.query("SELECT reg_no, name, group_id, student_sn FROM cpe417_students ORDER BY group_id, student_sn")).rows
      );
      const students: StudentRow[] = rows.map((r) => ({
        regNo: String(r.reg_no),
        name: String(r.name),
        groupId: Number(r.group_id),
        studentSn: Number(r.student_sn),
      }));
      return res.status(200).json({ students });
    }

    if (req.method === "POST") {
      const body = (typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body) || {};
      const raw = normalize(String(body.regNo || ""));
      if (!raw || digits(raw).length < 5) return res.status(400).json({ error: "Enter a valid registration number." });

      // Already in the hardcoded list (or the name table) — sign in directly.
      const known = resolveKnown(raw);
      for (const g of groups) {
        const s = g.students.find((st) => normalize(st.regNo) === normalize(known?.regNo ?? raw));
        if (s) {
          return res.status(200).json({ session: { regNo: s.regNo, studentSn: s.sn, groupId: g.id, name: s.name } });
        }
      }

      const regNo = known?.regNo ?? raw;
      const name = known?.name ?? regNo;

      const existing = await withClient(async (c) =>
        (await c.query("SELECT reg_no, name, group_id, student_sn FROM cpe417_students WHERE UPPER(reg_no) = UPPER($1)", [regNo])).rows
      );
      if (existing.length) {
        const r = existing[0];
        return res.status(200).json({
          session: sessionFrom({
            regNo: String(r.reg_no),
            name: String(r.name),
            groupId: Number(r.group_id),
            studentSn: Number(r.student_sn),
          }),
        });
      }

      // Auto-assign to the group with the fewest students; ties go to the
      // lowest group number. Group 1 is reserved for its original members.
      // With the current sheet that means 4 → 7 → 8 → 2 → 3 …
      const allIds = groups.map((g) => g.id).sort((a, b) => a - b);
      const eligibleIds = allIds.filter((id) => id !== 1);
      const groupIds = eligibleIds.length ? eligibleIds : allIds;
      const dbCounts = await withClient(async (c) =>
        (await c.query("SELECT group_id, COUNT(*)::int AS n FROM cpe417_students GROUP BY group_id")).rows
      );
      const extraByGroup = new Map(dbCounts.map((r) => [Number(r.group_id), Number(r.n)]));
      const sizeOf = (id: number) =>
        (groups.find((g) => g.id === id)?.students.length ?? 0) + (extraByGroup.get(id) ?? 0);
      const groupId = groupIds.reduce((best, id) => (sizeOf(id) < sizeOf(best) ? id : best), groupIds[0]);

      const hardcodedGroup = groups.find((g) => g.id === groupId);
      const baseMax = Math.max(0, ...(hardcodedGroup?.students ?? []).map((s) => s.sn));
      const dbMax = await withClient(async (c) =>
        (await c.query("SELECT COALESCE(MAX(student_sn), 0)::int AS m FROM cpe417_students WHERE group_id = $1", [groupId])).rows
      );

      let lastError: any;
      for (let attempt = 0; attempt < 5; attempt++) {
        const studentSn = Math.max(baseMax, Number(dbMax[0]?.m ?? 0)) + 1 + attempt;
        try {
          await withClient(async (c) => {
            await c.query(
              "INSERT INTO cpe417_students (reg_no, name, group_id, student_sn) VALUES ($1,$2,$3,$4)",
              [regNo, name, groupId, studentSn]
            );
          });
          return res.status(200).json({ session: sessionFrom({ regNo, name, groupId, studentSn }) });
        } catch (e: any) {
          if (e?.code === "23505") {
            lastError = e;
            continue;
          }
          throw e;
        }
      }
      throw lastError ?? new Error("Could not register student.");
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (e: any) {
    console.error("Students API error:", e);
    return res.status(500).json({ error: e?.message || "Server error" });
  }
}
