"""Standalone Python 3 replay harness (zero third-party dependencies).

Demonstrates plugging a non-JavaScript client into BridgeCheck via --replay-cmd:
the client reads `taskUid` (not `batchUid`) from the creation receipt to query
`/tasks/<taskUid>`, asserts status/type AND verifies returned `uid == taskUid`.
"""
import json
import sys


def run_client(observation: dict) -> dict:
    create_body = observation["steps"]["create"]["body"]
    read_body = observation["steps"]["read"]["body"]
    task_uid = create_body.get("taskUid")
    create_ok = isinstance(task_uid, int) and not isinstance(task_uid, bool)
    lookup_path = f"/tasks/{task_uid}"
    read_ok = (
        create_ok
        and read_body.get("status") == "succeeded"
        and read_body.get("type") == "dumpCreation"
        and read_body.get("uid") == task_uid
    )
    return {
        "steps": [
            {"key": "create", "method": "POST", "path": "/dumps", "passed": create_ok},
            {"key": "read", "method": "GET", "path": lookup_path, "passed": read_ok},
        ]
    }


def main() -> None:
    observation = json.load(sys.stdin)
    json.dump(run_client(observation), sys.stdout)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
