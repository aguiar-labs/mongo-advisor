# mongo-advisor

Lightweight MongoDB performance advisor that answers:

- **Which queries are slow?** — and why (COLLSCAN, high docs examined)
- **Which indexes are unused?** — wasting disk and slowing writes
- **Which indexes should be created?** — auto-suggested based on profiler data
- **What are the most common query patterns?** — with efficiency ratios

Works by reading MongoDB's built-in [database profiler](https://www.mongodb.com/docs/manual/tutorial/manage-the-database-profiler/) and [`$indexStats`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/indexStats/). Zero dependencies beyond the MongoDB driver. Ships with a Grafana dashboard.

![grafana-dashboard](https://github.com/user-attachments/assets/placeholder.png)

## Quick Start

```bash
# Enable MongoDB profiler (slow queries > 100ms)
mongosh --eval 'db.setProfilingLevel(1, { slowms: 100 })'

# Run mongo-advisor
MONGO_URI="mongodb://user:pass@localhost:27017/mydb?authSource=admin" \
DB_NAME="mydb" \
npx mongo-advisor
```

Or with Docker:

```bash
docker run -p 8080:8080 \
  -e MONGO_URI="mongodb://user:pass@mongo:27017/mydb?authSource=admin" \
  -e DB_NAME="mydb" \
  ghcr.io/aguiar-labs/mongo-advisor
```

## Endpoints

| Endpoint | Description |
|---|---|
| `GET /` | Summary with counts |
| `GET /slow-queries` | Individual slow queries with fields, time, plan |
| `GET /collscans` | Queries doing full collection scans, grouped by shape + `createIndex` suggestion |
| `GET /index-usage` | All indexes with usage count and `UNUSED`/`In use` status |
| `GET /query-shapes` | Most frequent query patterns with efficiency ratio |

## Example Output

### `GET /collscans`

```json
[
  {
    "collection": "orders",
    "op": "find",
    "fields": "status, createdAt",
    "shape": "{\"status\":\"?\",\"createdAt\":{\"$gte\":\"?\",\"$lte\":\"?\"}}",
    "count": 42,
    "avgMs": 187,
    "maxMs": 412,
    "avgDocsExamined": 100000,
    "avgReturned": 85,
    "suggestedIndex": "db.orders.createIndex({ status: 1, createdAt: 1 })"
  }
]
```

### `GET /index-usage`

```json
[
  { "collection": "users", "index": "email_1", "key": "{\"email\":1}", "ops": 1523, "status": "In use" },
  { "collection": "users", "index": "legacy_code_1", "key": "{\"legacy_code\":1}", "ops": 0, "status": "UNUSED" }
]
```

### `GET /query-shapes`

```json
[
  {
    "collection": "orders",
    "op": "find",
    "plan": "COLLSCAN",
    "fields": "status",
    "shape": "{\"status\":\"?\"}",
    "count": 120,
    "avgMs": 214,
    "efficiency": "1000:1",
  }
]
```

The `efficiency` field shows the ratio of documents examined to documents returned. `1000:1` means MongoDB scanned 1000 documents to return 1 — a strong signal that an index is needed.

## How It Works

1. Reads `system.profile` — MongoDB's built-in profiler collection that logs slow operations
2. Normalizes query shapes — replaces concrete values with `?` so `{status: "active"}` and `{status: "pending"}` are grouped as `{status: "?"}`
3. Extracts filters from both `find` commands and `aggregate` pipelines (`$match` stages)
4. Uses `$indexStats` to detect unused indexes
5. Suggests `createIndex` commands based on fields in unindexed queries

## Prerequisites

The MongoDB user needs these roles:

```javascript
db.createUser({
  user: "monitor",
  pwd: "...",
  roles: [
    { role: "clusterMonitor", db: "admin" },
    { role: "read", db: "local" },
    { role: "read", db: "yourdb" },
    { role: "dbAdmin", db: "yourdb" }  // required for $indexStats
  ]
})
```

Enable the profiler on the database you want to monitor:

```javascript
// Log operations slower than 100ms
db.setProfilingLevel(1, { slowms: 100 })

// Or permanently in mongod.conf:
// operationProfiling:
//   mode: slowOp
//   slowOpThresholdMs: 100
```

## Grafana Dashboard

A pre-built Grafana dashboard is included at [`grafana-dashboard.json`](./grafana-dashboard.json).

**Requirements:**
- [Infinity datasource plugin](https://grafana.com/grafana/plugins/yesoreyeram-infinity-datasource/) (`grafana-cli plugins install yesoreyeram-infinity-datasource`)

**Setup:**
1. Install the Infinity plugin and restart Grafana
2. Add an Infinity datasource (no config needed)
3. Import `grafana-dashboard.json` via Grafana → Dashboards → Import
4. Set the `advisor_url` variable to your mongo-advisor URL (e.g. `http://localhost:8080`)

The dashboard includes 5 panels:
- **Summary** — slow queries, COLLSCANs %, unused indexes (color-coded stats)
- **Collection Scans** — grouped by query shape with `createIndex` suggestions
- **Query Shapes** — most frequent patterns with efficiency ratio, COLLSCAN in red
- **Index Usage** — all indexes with UNUSED/In use status
- **Slow Queries** — detailed list with ms color-coded (green/yellow/red)

## Configuration

| Env Variable | Default | Description |
|---|---|---|
| `MONGO_URI` | `mongodb://localhost:27017` | MongoDB connection string |
| `DB_NAME` | `test` | Database to monitor |
| `PORT` | `8080` | HTTP server port |

## License

MIT
