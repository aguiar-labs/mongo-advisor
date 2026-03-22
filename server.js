const http = require("node:http");
const { MongoClient } = require("mongodb");

const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017";
const PORT = process.env.PORT || 8080;
const DB_NAME = process.env.DB_NAME || "test";

let client;
let db;

async function connect() {
  client = new MongoClient(MONGO_URI);
  await client.connect();
  db = client.db(DB_NAME);
  console.log(`Connected to MongoDB (${DB_NAME})`);
}

// ── helpers ──────────────────────────────────────────────

function json(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data, null, 2));
}

/**
 * Normalize a filter by replacing concrete values with "?" so queries with
 * different parameters but the same shape get grouped together.
 *
 *   { estado: "SP" }                  → { estado: "?" }
 *   { price: { $gt: 3000 } }         → { price: { $gt: "?" } }
 *   { $and: [{ a: 1 }, { b: 2 }] }   → { $and: [{ a: "?" }, { b: "?" }] }
 */
function normalizeFilter(obj) {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== "object") return "?";
  if (obj instanceof Date) return "?";
  if (Array.isArray(obj)) return obj.map(normalizeFilter);
  if (obj._bsontype || obj.$regularExpression) return "?";

  const result = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("$")) {
      result[k] = normalizeFilter(v);
    } else if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      result[k] = normalizeFilter(v);
    } else {
      result[k] = "?";
    }
  }
  return result;
}

/**
 * Extract the filter from a profiled command.
 * Handles find (command.filter) and aggregate (first $match in pipeline).
 */
function extractFilterFromCommand(command) {
  if (!command) return null;

  if (command.filter && typeof command.filter === "object" && Object.keys(command.filter).length > 0) {
    return command.filter;
  }

  if (command.pipeline && Array.isArray(command.pipeline)) {
    for (const stage of command.pipeline) {
      if (stage.$match) return stage.$match;
    }
  }

  return null;
}

/**
 * Recursively extract field names from a filter, handling $and/$or.
 */
function extractFields(filter) {
  if (!filter || typeof filter !== "object") return [];
  const fields = new Set();

  for (const [k, v] of Object.entries(filter)) {
    if (k === "$and" || k === "$or") {
      if (Array.isArray(v)) {
        for (const sub of v) extractFields(sub).forEach((f) => fields.add(f));
      }
    } else if (!k.startsWith("$")) {
      fields.add(k);
    }
  }

  return [...fields];
}

function suggestIndex(ns, fields) {
  if (!fields.length) return null;
  const col = ns.split(".").pop();
  const keys = fields.map((f) => `${f}: 1`).join(", ");
  return `db.${col}.createIndex({ ${keys} })`;
}

function describeOp(doc) {
  const cmd = doc.command;
  if (!cmd) return doc.op ?? "unknown";
  if (cmd.find) return "find";
  if (cmd.aggregate) return "aggregate";
  if (cmd.count) return "count";
  if (cmd.distinct) return "distinct";
  if (cmd.update) return "update";
  if (cmd.delete) return "delete";
  if (cmd.insert) return "insert";
  if (cmd.findAndModify) return "findAndModify";
  return doc.op ?? "command";
}

// ── GET /slow-queries ────────────────────────────────────

async function slowQueries(_req, res) {
  const rows = await db
    .collection("system.profile")
    .find({ millis: { $gt: 0 } })
    .sort({ millis: -1 })
    .limit(100)
    .toArray();

  const result = rows.map((r) => {
    const filter = extractFilterFromCommand(r.command);
    const fields = extractFields(filter);
    const shape = normalizeFilter(filter);
    return {
      collection: r.ns?.split(".").pop() ?? r.ns,
      op: describeOp(r),
      millis: r.millis,
      plan: r.planSummary ?? "N/A",
      docsExamined: r.docsExamined ?? 0,
      keysExamined: r.keysExamined ?? 0,
      nreturned: r.nreturned ?? 0,
      fields: fields.length ? fields.join(", ") : "N/A",
      shape: shape ? JSON.stringify(shape) : "N/A",
      sort: r.command?.sort ? JSON.stringify(normalizeFilter(r.command.sort)) : null,
      timestamp: r.ts,
    };
  });

  json(res, result);
}

// ── GET /collscans ───────────────────────────────────────

async function collscans(_req, res) {
  const rows = await db
    .collection("system.profile")
    .find({ planSummary: "COLLSCAN" })
    .sort({ millis: -1 })
    .toArray();

  const groups = new Map();

  for (const r of rows) {
    const filter = extractFilterFromCommand(r.command);
    const shape = normalizeFilter(filter);
    const shapeKey = JSON.stringify(shape) ?? "null";
    const ns = r.ns;
    const key = `${ns}::${shapeKey}`;

    if (!groups.has(key)) {
      const fields = extractFields(filter);
      groups.set(key, {
        collection: ns?.split(".").pop() ?? ns,
        op: describeOp(r),
        fields,
        shape: shape ? JSON.stringify(shape) : "N/A",
        count: 0,
        totalMs: 0,
        maxMs: 0,
        totalDocsExamined: 0,
        totalReturned: 0,
        ns,
      });
    }

    const g = groups.get(key);
    g.count++;
    g.totalMs += r.millis ?? 0;
    g.maxMs = Math.max(g.maxMs, r.millis ?? 0);
    g.totalDocsExamined += r.docsExamined ?? 0;
    g.totalReturned += r.nreturned ?? 0;
  }

  const result = [...groups.values()]
    .map((g) => ({
      collection: g.collection,
      op: g.op,
      fields: g.fields.length ? g.fields.join(", ") : "N/A",
      shape: g.shape,
      count: g.count,
      avgMs: Math.round(g.totalMs / g.count),
      maxMs: g.maxMs,
      avgDocsExamined: Math.round(g.totalDocsExamined / g.count),
      avgReturned: Math.round(g.totalReturned / g.count),
      suggestedIndex: suggestIndex(g.ns, g.fields),
    }))
    .sort((a, b) => b.count - a.count);

  json(res, result);
}

// ── GET /index-usage ─────────────────────────────────────

async function indexUsage(_req, res) {
  const collections = await db.listCollections().toArray();
  const result = [];

  for (const col of collections) {
    if (col.name.startsWith("system.")) continue;
    try {
      const stats = await db
        .collection(col.name)
        .aggregate([{ $indexStats: {} }])
        .toArray();

      for (const s of stats) {
        result.push({
          collection: col.name,
          index: s.name,
          key: JSON.stringify(s.key),
          ops: s.accesses.ops,
          since: s.accesses.since,
          status: s.accesses.ops === 0 ? "UNUSED" : "In use",
        });
      }
    } catch {
      // skip collections without permission
    }
  }

  result.sort((a, b) => a.ops - b.ops);
  json(res, result);
}

// ── GET /query-shapes ────────────────────────────────────

async function queryShapes(_req, res) {
  const allDocs = await db
    .collection("system.profile")
    .find({ op: { $in: ["query", "command"] } })
    .sort({ millis: -1 })
    .toArray();

  const groups = new Map();

  for (const r of allDocs) {
    const filter = extractFilterFromCommand(r.command);
    const shape = normalizeFilter(filter);
    const shapeKey = JSON.stringify(shape) ?? "null";
    const ns = r.ns;
    const plan = r.planSummary ?? "N/A";
    const key = `${ns}::${plan}::${shapeKey}`;

    if (!groups.has(key)) {
      groups.set(key, {
        ns,
        plan,
        filter,
        shape,
        sort: r.command?.sort ?? null,
        count: 0,
        totalMs: 0,
        maxMs: 0,
        totalDocsExamined: 0,
        totalReturned: 0,
        op: describeOp(r),
      });
    }

    const g = groups.get(key);
    g.count++;
    g.totalMs += r.millis ?? 0;
    g.maxMs = Math.max(g.maxMs, r.millis ?? 0);
    g.totalDocsExamined += r.docsExamined ?? 0;
    g.totalReturned += r.nreturned ?? 0;
  }

  const rows = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 50);

  const result = rows.map((r) => {
    const fields = extractFields(r.filter);
    const avgReturned = r.count > 0 ? r.totalReturned / r.count : 1;
    const avgDocsExamined = r.count > 0 ? r.totalDocsExamined / r.count : 0;
    const returned = avgReturned || 1;
    return {
      collection: r.ns?.split(".").pop() ?? r.ns,
      op: r.op,
      plan: r.plan,
      count: r.count,
      avgMs: Math.round(r.totalMs / r.count),
      maxMs: r.maxMs,
      avgDocsExamined: Math.round(avgDocsExamined),
      avgReturned: Math.round(avgReturned),
      efficiency: `${Math.round(avgDocsExamined / returned)}:1`,
      fields: fields.length ? fields.join(", ") : "N/A",
      shape: r.shape ? JSON.stringify(r.shape) : "N/A",
      sort: r.sort ? JSON.stringify(normalizeFilter(r.sort)) : null,
    };
  });

  json(res, result);
}

// ── GET /summary ─────────────────────────────────────────

async function summary(_req, res) {
  const totalSlow = await db.collection("system.profile").countDocuments({});
  const totalCollscans = await db
    .collection("system.profile")
    .countDocuments({ planSummary: "COLLSCAN" });

  const collections = await db.listCollections().toArray();
  let totalIndexes = 0;
  let unusedIndexes = 0;

  for (const col of collections) {
    if (col.name.startsWith("system.")) continue;
    try {
      const stats = await db
        .collection(col.name)
        .aggregate([{ $indexStats: {} }])
        .toArray();
      totalIndexes += stats.length;
      unusedIndexes += stats.filter((s) => s.accesses.ops === 0).length;
    } catch {
      // skip
    }
  }

  json(res, {
    slowQueries: totalSlow,
    collscans: totalCollscans,
    collscanPercent: totalSlow > 0 ? Math.round((totalCollscans / totalSlow) * 100) : 0,
    indexes: totalIndexes,
    unusedIndexes,
    endpoints: {
      "/slow-queries": "Slow queries with fields, execution time, and plan",
      "/collscans": "Collection scans grouped by query shape + createIndex suggestion",
      "/index-usage": "All indexes and whether they are being used",
      "/query-shapes": "Most frequent query patterns with efficiency ratio",
      "/summary": "This summary",
    },
  });
}

// ── router ───────────────────────────────────────────────

const routes = {
  "/slow-queries": slowQueries,
  "/collscans": collscans,
  "/index-usage": indexUsage,
  "/query-shapes": queryShapes,
  "/summary": summary,
  "/": summary,
};

const server = http.createServer(async (req, res) => {
  const url = req.url?.split("?")[0];
  const handler = routes[url];
  if (!handler) return json(res, { error: "Not found", endpoints: Object.keys(routes) }, 404);
  try {
    await handler(req, res);
  } catch (err) {
    json(res, { error: err.message }, 500);
  }
});

connect()
  .then(() => {
    server.listen(PORT, () => console.log(`mongo-advisor running on :${PORT}`));
  })
  .catch((err) => {
    console.error("Failed to connect:", err.message);
    process.exit(1);
  });
