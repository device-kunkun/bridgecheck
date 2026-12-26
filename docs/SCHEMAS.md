# BridgeCheck JSON Input and Output Formats

## 1. Workflow Trace (`direct.json` / `adapted.json`)

Traces may represent `steps` either as an object keyed by `operationId` (for workflows where each operation is called once) or as an ordered array of step objects (required when an operation is invoked multiple times in one workflow):

```json
{
  "baselineValid": true,
  "preconditionsMatched": true,
  "steps": [
    {
      "stepId": "list-1",
      "operationId": "listTickets",
      "request": {
        "method": "GET",
        "path": "/tickets",
        "query": [["tags", "urgent,billing"]],
        "headers": { "x-request-id": "req-1" },
        "mediaType": "application/json",
        "body": null,
        "bodyBase64": null
      },
      "response": {
        "status": 200,
        "errorClass": "success",
        "body": { "items": [] }
      },
      "mcpResult": {
        "isError": false,
        "metadata": { "http": { "status": 200, "contentType": "application/json" } },
        "structuredContent": {},
        "content": [{ "type": "text", "text": "{}" }]
      }
    }
  ]
}
```

- `bodyBase64` may be omitted, `null` (treated as absent), or a valid base64 string (decoded to raw bytes for `exact-bytes`).
- In `adapted.json`, if `mcpResult` is present, BridgeCheck interprets typed `status`, `errorClass`, and `mediaType` via `interpretMcp`.
- For `identity-flow` obligations, BridgeCheck automatically derives `pathSegments` from `request.path` (or `path`) and maps `response.body` to `body`, so mined obligations can be passed directly into `bridgecheck compare`.

## 2. Replay Observation (`observation.json`)

Input passed to `mine-identity` and `replay-metadata`:

```json
{
  "steps": {
    "create": {
      "method": "POST",
      "status": 201,
      "headers": { "Location": "/items/17" },
      "body": { "id": 17, "iid": 17 }
    },
    "read": {
      "method": "GET",
      "status": 200,
      "body": { "id": 17, "iid": 17, "state": "opened" }
    }
  }
}
```

## 3. Replay Harness Output Contract

A JS replay module exports `async function replay(observation)` (or default export). An external `--replay-cmd` executable reads `observation` JSON on stdin and writes the following JSON object to stdout (each `key` must be unique within a single run):

```json
{
  "steps": [
    { "key": "create", "method": "POST", "path": "/items", "passed": true },
    { "key": "read", "method": "GET", "path": "/items/17", "passed": true }
  ]
}
```

## 4. Workflow Comparison Report (`compare` output)

```json
{
  "verdict": "pass | divergent | invalid-baseline | unresolved",
  "summary": {
    "total": 5,
    "applicable": 4,
    "pass": 1,
    "divergent": 1,
    "unresolved": 2,
    "invalidBaseline": 0
  },
  "localAlerts": [],
  "checks": []
}
```

Verdict precedence: `invalid-baseline` > `unresolved` > `divergent` > `pass`. With `--fail-on`, CLI exit codes are `2` (`divergent`), `3` (`invalid-baseline`), and `4` (`unresolved`).
