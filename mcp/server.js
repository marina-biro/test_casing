// MCP server za TC / Test Case Tool.
// Claude preko njega cita suite-ove, test caseove i istoriju statusa iz iste
// Supabase baze koju koriste lokalna i Vercel verzija alata, i menja postojece
// test caseove (update_test_case) - samo nalog sa ulogom "qa", kao u aplikaciji.
//
// Konfiguracija:
//   ../.env      -> VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY (vec postoji za app)
//   ./.env       -> TC_EMAIL, TC_PASSWORD (tvoj login u alat; fajl je u .gitignore)
// Prijava ide tvojim nalogom, pa vazi isti RLS kao u aplikaciji.
//
// Provera bez Claude-a:  node server.js --check
// Import iz fajla:       node server.js --import cases.json --task INDIGO-123 [--dry-run]

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]]) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv(join(here, ".env"));
loadEnv(join(here, "..", ".env"));

const URL_ = process.env.VITE_SUPABASE_URL;
const KEY = process.env.VITE_SUPABASE_ANON_KEY;
if (!URL_ || !KEY) {
  console.error("Nedostaju VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY (../.env).");
  process.exit(1);
}

const supabase = createClient(URL_, KEY, {
  auth: { persistSession: false, autoRefreshToken: true },
});

let loginPromise = null;
function ensureLogin() {
  if (!loginPromise) {
    loginPromise = (async () => {
      const email = process.env.TC_EMAIL;
      const password = process.env.TC_PASSWORD;
      if (!email || !password) {
        throw new Error("Nedostaju TC_EMAIL / TC_PASSWORD u mcp/.env (login za Test Case Tool).");
      }
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw new Error("Prijava nije uspela: " + error.message);
    })().catch((e) => { loginPromise = null; throw e; });
  }
  return loginPromise;
}

// Supabase vraca max 1000 redova po upitu
async function pageAll(build) {
  const PAGE = 1000;
  let out = [], from = 0;
  for (;;) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    out = out.concat(data || []);
    if (!data || data.length < PAGE) break;
    from += PAGE;
  }
  return out;
}

async function suiteMap() {
  const { data, error } = await supabase.from("suites").select("id,name,position").order("position");
  if (error) throw error;
  return new Map((data || []).map((s) => [s.id, s]));
}

async function resolveSuiteIds(suite) {
  if (!suite) return null;
  const all = [...(await suiteMap()).values()];
  const q = suite.toLowerCase();
  return all.filter((s) => s.id === suite || (s.name || "").toLowerCase().includes(q)).map((s) => s.id);
}

const CASE_LIST_COLS =
  "id,suite_id,case_id,title,status,environment,priority,case_type,task,position,created_by_name,created_at";

const ok = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: String(e?.message || e) }] });
const wrap = (fn) => async (args) => {
  try { await ensureLogin(); return ok(await fn(args || {})); } catch (e) { return fail(e); }
};

const STATUS = z.enum(["created", "not_executed", "pass", "fail", "review", "blocked"]);

const server = new McpServer({ name: "test-case-tool", version: "0.1.0" });

server.registerTool(
  "list_suites",
  {
    title: "Lista suite-ova",
    description: "Svi suite-ovi iz Test Case Tool-a sa brojem test caseova i brojem po statusu.",
    inputSchema: {},
  },
  wrap(async () => {
    const suites = await suiteMap();
    const cases = await pageAll(() => supabase.from("test_cases").select("suite_id,status"));
    const stats = new Map();
    for (const c of cases) {
      const s = stats.get(c.suite_id) || { total: 0, byStatus: {} };
      s.total++;
      s.byStatus[c.status] = (s.byStatus[c.status] || 0) + 1;
      stats.set(c.suite_id, s);
    }
    return [...suites.values()].map((s) => ({ id: s.id, name: s.name, ...(stats.get(s.id) || { total: 0, byStatus: {} }) }));
  })
);

server.registerTool(
  "search_test_cases",
  {
    title: "Pretraga test caseova",
    description:
      "Pretrazuje test caseove. Tekst se trazi u case_id, naslovu, cilju (objective), task-u, notes, biznis dokumentaciji i koracima. " +
      "Vraca kratku listu (bez koraka); za detalje koristi get_test_case.",
    inputSchema: {
      text: z.string().optional().describe("Tekst za pretragu (npr. 'oglas', 'INDIGO-123', 'TC-45')"),
      suite: z.string().optional().describe("Ime suite-a (deo imena) ili njegov id"),
      status: z.array(STATUS).optional(),
      environment: z.string().optional().describe("npr. Chrome, API, Android"),
      task: z.string().optional().describe("Jira task, npr. INDIGO-123 (deo je dovoljan)"),
      priority: z.enum(["core", "medium", "edge"]).optional(),
      case_type: z.enum(["positive", "negative"]).optional(),
      limit: z.number().int().min(1).max(500).default(100),
    },
  },
  wrap(async (a) => {
    const suiteIds = await resolveSuiteIds(a.suite);
    if (suiteIds && suiteIds.length === 0) return { count: 0, cases: [], note: "Nema suite-a koji odgovara: " + a.suite };
    const suites = await suiteMap();
    const cols = a.text ? CASE_LIST_COLS + ",objective,notes,business_documentation,steps" : CASE_LIST_COLS;
    const rows = await pageAll(() => {
      let q = supabase.from("test_cases").select(cols).order("position");
      if (suiteIds) q = q.in("suite_id", suiteIds);
      if (a.status?.length) q = q.in("status", a.status);
      if (a.environment) q = q.contains("environment", [a.environment]);
      if (a.task) q = q.ilike("task", `%${a.task}%`);
      if (a.priority) q = q.eq("priority", a.priority);
      if (a.case_type) q = q.eq("case_type", a.case_type);
      return q;
    });
    let hits = rows;
    if (a.text) {
      const t = a.text.toLowerCase();
      hits = rows.filter((r) =>
        [r.case_id, r.title, r.objective, r.task, r.notes, r.business_documentation, JSON.stringify(r.steps || [])]
          .some((v) => (v || "").toString().toLowerCase().includes(t))
      );
    }
    return {
      count: hits.length,
      shown: Math.min(hits.length, a.limit),
      cases: hits.slice(0, a.limit).map((r) => ({
        id: r.id,
        caseId: r.case_id,
        title: r.title,
        suite: suites.get(r.suite_id)?.name || r.suite_id,
        status: r.status,
        priority: r.priority,
        caseType: r.case_type,
        environment: r.environment,
        task: r.task,
        createdBy: r.created_by_name,
      })),
    };
  })
);

server.registerTool(
  "get_test_case",
  {
    title: "Detalji test casea",
    description: "Ceo test case: cilj, biznis dokumentacija, preduslovi, test podaci, koraci, actual result, notes i istorija statusa.",
    inputSchema: {
      id: z.string().describe("case_id iz alata (npr. TC-123) ili UUID"),
      history_limit: z.number().int().min(0).max(200).default(20),
    },
  },
  wrap(async ({ id, history_limit }) => {
    const isUuid = /^[0-9a-f-]{36}$/i.test(id);
    const { data: rows, error } = await supabase.from("test_cases").select("*").eq(isUuid ? "id" : "case_id", id);
    if (error) throw error;
    if (!rows?.length) throw new Error("Nema test casea: " + id);
    const suites = await suiteMap();
    const out = [];
    for (const r of rows) {
      const { data: hist, error: e2 } = await supabase
        .from("status_history")
        .select("status,changed_by_name,changed_at,task")
        .eq("test_case_id", r.id)
        .order("changed_at", { ascending: false })
        .limit(history_limit);
      if (e2) throw e2;
      out.push({
        id: r.id,
        caseId: r.case_id,
        title: r.title,
        suite: suites.get(r.suite_id)?.name || r.suite_id,
        status: r.status,
        priority: r.priority,
        caseType: r.case_type,
        environment: r.environment,
        task: r.task,
        objective: r.objective,
        businessDocumentation: r.business_documentation,
        preconditions: r.preconditions,
        testData: r.test_data,
        steps: (r.steps || []).map((s, i) => ({ n: i + 1, ...s, image: s.image ? (s.image.startsWith("data:") ? "[base64 slika]" : "[slika]") : undefined })),
        postconditions: r.postconditions,
        actualResult: r.actual_result,
        actualResultImages: (r.actual_result_images || []).length,
        notes: r.notes,
        createdBy: r.created_by_name,
        createdAt: r.created_at,
        history: (hist || []).map((h) => ({ status: h.status, by: h.changed_by_name, at: h.changed_at, task: h.task })),
      });
    }
    return out.length === 1 ? out[0] : out;
  })
);

server.registerTool(
  "test_case_stats",
  {
    title: "Statistika",
    description: "Brojevi test caseova grupisani po statusu, suite-u, environmentu, prioritetu, tipu ili tasku (opciono filtrirano po suite-u ili tasku).",
    inputSchema: {
      group_by: z.enum(["status", "suite", "environment", "priority", "case_type", "task"]).default("status"),
      suite: z.string().optional(),
      task: z.string().optional(),
    },
  },
  wrap(async (a) => {
    const suiteIds = await resolveSuiteIds(a.suite);
    if (suiteIds && suiteIds.length === 0) return { note: "Nema suite-a koji odgovara: " + a.suite };
    const suites = await suiteMap();
    const rows = await pageAll(() => {
      let q = supabase.from("test_cases").select("suite_id,status,environment,priority,case_type,task");
      if (suiteIds) q = q.in("suite_id", suiteIds);
      if (a.task) q = q.ilike("task", `%${a.task}%`);
      return q;
    });
    const counts = {};
    const add = (k) => { k = k ?? "(prazno)"; counts[k] = (counts[k] || 0) + 1; };
    for (const r of rows) {
      if (a.group_by === "suite") add(suites.get(r.suite_id)?.name || r.suite_id);
      else if (a.group_by === "environment") (r.environment?.length ? r.environment : [null]).forEach(add);
      else add(r[a.group_by] || null);
    }
    return { total: rows.length, group_by: a.group_by, counts };
  })
);

server.registerTool(
  "recent_status_changes",
  {
    title: "Poslednje promene statusa",
    description: "Poslednje promene statusa (ko, kada, koji TC), opciono od datuma ili po osobi/statusu.",
    inputSchema: {
      since: z.string().optional().describe("ISO datum, npr. 2026-12-01"),
      by: z.string().optional().describe("ime u alatu, npr. marina.b"),
      status: STATUS.optional(),
      limit: z.number().int().min(1).max(500).default(50),
    },
  },
  wrap(async (a) => {
    let q = supabase
      .from("status_history")
      .select("test_case_id,status,changed_by_name,changed_at,task")
      .order("changed_at", { ascending: false })
      .limit(a.limit);
    if (a.since) q = q.gte("changed_at", a.since);
    if (a.by) q = q.ilike("changed_by_name", `%${a.by}%`);
    if (a.status) q = q.eq("status", a.status);
    const { data, error } = await q;
    if (error) throw error;
    const ids = [...new Set((data || []).map((h) => h.test_case_id))];
    const { data: cases, error: e2 } = ids.length
      ? await supabase.from("test_cases").select("id,case_id,title").in("id", ids)
      : { data: [] };
    if (e2) throw e2;
    const cm = new Map((cases || []).map((c) => [c.id, c]));
    return (data || []).map((h) => ({
      caseId: cm.get(h.test_case_id)?.case_id,
      title: cm.get(h.test_case_id)?.title,
      status: h.status,
      by: h.changed_by_name,
      at: h.changed_at,
      task: h.task,
    }));
  })
);

// ---------- izmena ----------

// isto kao nameFromEmail u src/storageShim.js: ime.prezime@... -> "ime.p"
function nameFromEmail(email) {
  if (!email) return null;
  const local = email.split("@")[0];
  const parts = local.split(".").filter(Boolean);
  return parts.length >= 2 ? parts[0] + "." + parts[1][0] : local;
}

async function currentUser() {
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error) throw error;
  const { data, error: e2 } = await supabase.from("user_roles").select("role").eq("user_id", user.id).maybeSingle();
  if (e2) throw e2;
  return { name: nameFromEmail(user.email), role: data?.role || "viewer" };
}

const MARK = z.enum(["fail", "review"]).nullable();
const STEP_REF = z.union([z.number().int().min(1), z.string()])
  .describe("Redni broj koraka (1, 2, ...) kako ga vraca get_test_case, ili id koraka");

// polje u alatu -> kolona u bazi
const FIELD_COLS = {
  title: "title",
  objective: "objective",
  business_documentation: "business_documentation",
  preconditions: "preconditions",
  test_data: "test_data",
  postconditions: "postconditions",
  notes: "notes",
  actual_result: "actual_result",
  task: "task",
  priority: "priority",
  case_type: "case_type",
  environment: "environment",
};

server.registerTool(
  "update_test_case",
  {
    title: "Izmena test casea",
    description:
      "Menja jedan postojeci test case. Menjaju se samo navedena polja; ostala ostaju kakva jesu. " +
      "Koraci: update_steps menja postojece (redni broj ili id; slika i id koraka ostaju), add_steps dodaje nove " +
      "(na kraj ili posle zadatog koraka), remove_steps brise. Redni brojevi u update_steps/remove_steps/after se odnose " +
      "na stanje PRE izmene. append_notes dodaje tekst na kraj notes u novom redu. " +
      "Promena statusa upisuje red u istoriju statusa sa imenom ulogovanog korisnika. " +
      "Ne pravi nove test caseove i ne menja slike. Vraca sta je promenjeno.",
    inputSchema: {
      id: z.string().describe("case_id (npr. FE-02) ili UUID; ako vise TC-ova ima isti case_id, koristi UUID"),
      title: z.string().optional(),
      objective: z.string().optional(),
      business_documentation: z.string().optional(),
      preconditions: z.string().optional(),
      test_data: z.string().optional(),
      postconditions: z.string().optional(),
      notes: z.string().optional().describe("Zamenjuje ceo notes"),
      append_notes: z.string().optional().describe("Dodaje na kraj postojeceg notes (novi red)"),
      actual_result: z.string().optional(),
      task: z.string().nullable().optional(),
      priority: z.enum(["core", "medium", "edge"]).optional(),
      case_type: z.enum(["positive", "negative"]).optional(),
      environment: z.array(z.string()).optional().describe("Zamenjuje celu listu, npr. [\"API\"]"),
      status: STATUS.optional(),
      update_steps: z.array(z.object({
        step: STEP_REF,
        action: z.string().optional(),
        expected: z.string().optional(),
        testData: z.string().optional(),
        mark: MARK.optional().describe("fail, review ili null (skida oznaku)"),
      })).optional(),
      add_steps: z.array(z.object({
        action: z.string(),
        expected: z.string().default(""),
        testData: z.string().default(""),
        mark: MARK.optional(),
        after: STEP_REF.optional().describe("Posle kog koraka; bez ovoga ide na kraj"),
      })).optional(),
      remove_steps: z.array(STEP_REF).optional(),
    },
  },
  wrap(async (a) => {
    const me = await currentUser();
    if (me.role !== "qa") throw new Error(`Nalog ${me.name} ima ulogu "${me.role}"; menjati moze samo uloga "qa".`);

    const isUuid = /^[0-9a-f-]{36}$/i.test(a.id);
    const { data: rows, error } = await supabase.from("test_cases").select("*").eq(isUuid ? "id" : "case_id", a.id);
    if (error) throw error;
    if (!rows?.length) throw new Error("Nema test casea: " + a.id);
    if (rows.length > 1) {
      throw new Error(`Vise TC-ova ima case_id ${a.id}; navedi UUID: ` + rows.map((r) => `${r.id} (${r.title})`).join(", "));
    }
    const row = rows[0];
    const patch = {};
    const changes = [];

    for (const [arg, col] of Object.entries(FIELD_COLS)) {
      if (a[arg] === undefined) continue;
      if (JSON.stringify(a[arg]) === JSON.stringify(row[col])) continue;
      patch[col] = a[arg];
      changes.push(arg);
    }
    if (a.append_notes) {
      const base = patch.notes ?? row.notes ?? "";
      patch.notes = base ? base.replace(/\s+$/, "") + "\n" + a.append_notes : a.append_notes;
      if (!changes.includes("notes")) changes.push("notes");
    }

    // koraci: sve reference se razresavaju na stanje pre izmene
    const before = row.steps || [];
    const findStep = (ref) => {
      const s = typeof ref === "number" ? before[ref - 1] : before.find((x) => x.id === ref);
      if (!s) throw new Error("Nema koraka: " + ref + ` (TC ima ${before.length} koraka)`);
      return s;
    };
    if (a.update_steps?.length || a.add_steps?.length || a.remove_steps?.length) {
      const edits = new Map();
      for (const u of a.update_steps || []) {
        const s = findStep(u.step);
        const e = { ...(edits.get(s.id) || {}) };
        for (const k of ["action", "expected", "testData", "mark"]) if (u[k] !== undefined) e[k] = u[k];
        edits.set(s.id, e);
      }
      const removed = new Set((a.remove_steps || []).map((r) => findStep(r).id));
      const inserts = new Map(); // id koraka posle kog se ubacuje ("" = kraj)
      for (const n of a.add_steps || []) {
        const key = n.after !== undefined ? findStep(n.after).id : "";
        const list = inserts.get(key) || [];
        list.push({ id: crypto.randomUUID(), action: n.action, testData: n.testData, expected: n.expected, mark: n.mark ?? null, image: null });
        inserts.set(key, list);
      }
      const after = [];
      for (const s of before) {
        if (!removed.has(s.id)) after.push(edits.has(s.id) ? { ...s, ...edits.get(s.id) } : s);
        after.push(...(inserts.get(s.id) || []));
      }
      after.push(...(inserts.get("") || []));
      patch.steps = after;
      if (edits.size) changes.push(`koraci izmenjeni: ${[...edits.keys()].map((id) => before.findIndex((s) => s.id === id) + 1).join(", ")}`);
      if (removed.size) changes.push(`koraci obrisani: ${[...removed].map((id) => before.findIndex((s) => s.id === id) + 1).join(", ")}`);
      const added = (a.add_steps || []).length;
      if (added) changes.push(`koraka dodato: ${added}`);
    }

    const statusChanged = a.status !== undefined && a.status !== row.status;
    if (statusChanged) {
      patch.status = a.status;
      changes.push(`status: ${row.status} -> ${a.status}`);
    }

    if (!Object.keys(patch).length) return { caseId: row.case_id, changed: [], note: "Nista nije promenjeno (iste vrednosti)." };

    const { error: e1 } = await supabase.from("test_cases").update(patch).eq("id", row.id);
    if (e1) throw e1;
    if (statusChanged) {
      const { error: e2 } = await supabase.from("status_history").insert({
        test_case_id: row.id,
        status: a.status,
        changed_by_name: me.name,
        changed_at: new Date().toISOString(),
        task: (patch.task !== undefined ? patch.task : row.task) || null,
      });
      if (e2) throw new Error("TC je izmenjen, ali upis u istoriju statusa nije uspeo: " + e2.message);
    }
    return {
      caseId: row.case_id,
      id: row.id,
      changed: changes,
      steps: patch.steps
        ? patch.steps.map((s, i) => ({ n: i + 1, action: s.action, expected: s.expected, mark: s.mark ?? null }))
        : undefined,
    };
  })
);

// ---------- import novih test caseova ----------
// Isto kao Import CSV u aplikaciji (src/ImportModal.jsx + tc-import u storageShim.js):
// jedan poziv import_test_cases RPC-a = jedna transakcija; ako bilo sta padne, baza ostaje netaknuta.

const PRIORITY = z.enum(["core", "medium", "edge"]);
const CASE_TYPE = z.enum(["positive", "negative"]);
const ENVIRONMENTS = ["Chrome", "Firefox", "Safari", "Edge", "iPhone", "Android", "Tablet", "API"];

const NEW_CASE = z.object({
  id: z.string().optional().describe("case_id (npr. KIB-01); prazno -> alat dodeljuje TC_xxx"),
  suite: z.string().describe("Ime suite-a; ako ne postoji (tacno ime, bez obzira na velika/mala slova), pravi se novi"),
  title: z.string().min(1),
  objective: z.string().default(""),
  business_documentation: z.string().default(""),
  preconditions: z.string().default(""),
  test_data: z.string().default(""),
  postconditions: z.string().default(""),
  environment: z.array(z.enum(ENVIRONMENTS)).default([]),
  notes: z.string().default(""),
  priority: PRIORITY.default("medium"),
  case_type: CASE_TYPE.default("positive"),
  task: z.string().optional().describe("Jira task samo za ovaj TC; inace vazi task sa nivoa poziva"),
  steps: z.array(z.object({
    action: z.string().min(1),
    expected: z.string().default(""),
    testData: z.string().default(""),
  })).min(1),
});

async function importCases({ cases, task, dry_run }) {
  const me = await currentUser();
  if (me.role !== "qa") throw new Error(`Nalog ${me.name} ima ulogu "${me.role}"; importovati moze samo uloga "qa".`);

  // case_id: jedinstven u fajlu i u bazi
  const ids = cases.map((c) => (c.id || "").trim()).filter(Boolean);
  const dupInFile = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dupInFile.length) throw new Error("case_id se ponavlja u ulazu: " + [...new Set(dupInFile)].join(", "));
  if (ids.length) {
    const { data, error } = await supabase.from("test_cases").select("case_id").in("case_id", ids);
    if (error) throw error;
    if (data?.length) throw new Error("case_id vec postoji u alatu: " + data.map((r) => r.case_id).join(", "));
  }

  // suite-ovi: postojeci po imenu, ostali se prave
  const existing = [...(await suiteMap()).values()];
  const byName = new Map(existing.map((s) => [(s.name || "").trim().toLowerCase(), s.id]));
  let nextPos = existing.reduce((m, s) => Math.max(m, s.position ?? 0), -1) + 1;
  const newSuites = [];
  for (const c of cases) {
    const name = c.suite.trim();
    const k = name.toLowerCase();
    if (!byName.has(k)) {
      const s = { id: crypto.randomUUID(), name, position: nextPos++ };
      byName.set(k, s.id);
      newSuites.push(s);
    }
  }

  const rows = cases.map((c) => ({
    id: crypto.randomUUID(),
    suite_id: byName.get(c.suite.trim().toLowerCase()),
    case_id: (c.id || "").trim(),
    title: c.title,
    objective: c.objective,
    business_documentation: c.business_documentation,
    business_documentation_images: [],
    preconditions: c.preconditions,
    test_data: c.test_data,
    postconditions: c.postconditions,
    environment: c.environment,
    notes: c.notes,
    actual_result: "",
    task: (c.task ?? task)?.trim() || null,
    priority: c.priority,
    case_type: c.case_type,
    actual_result_images: [],
    steps: c.steps.map((s) => ({
      id: crypto.randomUUID(), action: s.action, testData: s.testData, expected: s.expected, mark: null, image: null,
    })),
    status: "created",
    created_by_name: me.name,
  }));

  const summary = {
    cases: rows.length,
    steps: rows.reduce((n, r) => n + r.steps.length, 0),
    newSuites: newSuites.map((s) => s.name),
    existingSuites: [...new Set(cases.map((c) => c.suite.trim()))].filter((n) => !newSuites.some((s) => s.name === n)),
    task: task || null,
    by: me.name,
  };
  if (dry_run) return { dryRun: true, ...summary };

  const { data, error } = await supabase.rpc("import_test_cases", { payload: { suites: newSuites, cases: rows } });
  if (error) throw new Error("Import nije uspeo (baza nije menjana): " + error.message);
  const assigned = new Map((data?.cases || []).map((r) => [r.id, r]));
  return {
    imported: true,
    ...summary,
    created: rows.map((r) => ({ caseId: assigned.get(r.id)?.case_id || r.case_id, id: r.id, title: r.title })),
  };
}

server.registerTool(
  "create_test_cases",
  {
    title: "Import novih test caseova",
    description:
      "Pravi nove test caseove (isto kao Import CSV u alatu, jedna transakcija: ili sve ili nista). " +
      "Suite se trazi po tacnom imenu, a ako ne postoji pravi se novi. Status je uvek 'created'. " +
      "Odbija ako case_id vec postoji. Samo uloga 'qa'. dry_run: true samo proverava i vraca sta bi se napravilo.",
    inputSchema: {
      cases: z.array(NEW_CASE).min(1),
      task: z.string().optional().describe("Jira task za sve TC-ove, npr. INDIGO-10717 (upisuje se i u istoriju statusa)"),
      dry_run: z.boolean().default(false),
    },
  },
  wrap(importCases)
);

const argAfter = (flag) => { const i = process.argv.indexOf(flag); return i > -1 ? process.argv[i + 1] : undefined; };

if (process.argv.includes("--import")) {
  // node server.js --import cases.json [--task INDIGO-123] [--dry-run]
  // cases.json: {"cases":[...]} ili niz, isti oblik kao create_test_cases (format iz test-case-generator skill-a)
  try {
    await ensureLogin();
    const raw = JSON.parse(readFileSync(argAfter("--import"), "utf8").replace(/^﻿/, ""));
    const parsed = z.array(NEW_CASE).min(1).parse(Array.isArray(raw) ? raw : raw.cases);
    const res = await importCases({ cases: parsed, task: argAfter("--task"), dry_run: process.argv.includes("--dry-run") });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  } catch (e) {
    console.error("GRESKA:", e.message || e);
    process.exit(1);
  }
} else if (process.argv.includes("--check")) {
  try {
    await ensureLogin();
    const { count, error } = await supabase.from("test_cases").select("id", { count: "exact", head: true });
    if (error) throw error;
    console.log(`OK - prijava uspela, test caseova vidljivo: ${count}`);
    process.exit(0);
  } catch (e) {
    console.error("GRESKA:", e.message || e);
    process.exit(1);
  }
} else {
  await server.connect(new StdioServerTransport());
}
