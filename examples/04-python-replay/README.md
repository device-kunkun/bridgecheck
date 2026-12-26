# Example 4: Cross-Language Python Replay (`--replay-cmd`)

This self-contained Python 3 example requires no external pip packages and demonstrates how a non-JavaScript client integrates with BridgeCheck via stdin/stdout JSON:

```bash
node bin/bridgecheck.mjs mine-identity \
  examples/04-python-replay/observation.json \
  --replay-cmd "python examples/04-python-replay/replay.py" \
  --source-file examples/04-python-replay/replay.py
```

Even though `taskUid` and `batchUid` are both `2` in the initial observation, BridgeCheck perturbs each candidate independently and identifies `/steps/create/body/taskUid` as the lookup source and `/steps/read/body/uid` as the verified read-back identifier, while recording the SHA-256 hash of `replay.py` in `harnessSourceSha256`.
