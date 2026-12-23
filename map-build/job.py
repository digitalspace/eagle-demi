"""Container Apps job: take one {loadId} from map-build, build it, hand {loadId} to map-commit.
A delivery that cannot load still gets report.json ({"ok": false, "error": {...}}) and a commit message.
MAP_JOB_MODE=import runs imports.py on map-import instead."""
import hashlib
import json
import logging
import os
import re
import sys
import tempfile
from pathlib import Path

from build import BuildError, build
from specs import SPECS

log = logging.getLogger("map-build")

POISON_AT = 3
VISIBILITY_SECONDS = 3600
LOAD_ID = re.compile(r"^[A-Za-z0-9-]{1,64}$")
IMPORT_QUEUES = ("map-import", "map-import-poison", "map-import-done")


def find_link(blobs, load_id):
    """The API writes {"source": "<layer>/<sha256>/<file>", "projects": {"<Track id>": {"projectId",
    "level"}}} before it enqueues; the message names only the load, so each layer is tried."""
    for layer in SPECS:
        raw = blobs.read("builds", f"{layer}/{load_id}/link.json")
        if raw is not None:
            return layer, json.loads(raw)
    return None, None


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def build_load(blobs, layer, load_id, link):
    prefix = f"{layer}/{load_id}"
    source = link.get("source") or ""
    with tempfile.TemporaryDirectory(prefix="map-build-") as td:
        work = Path(td)
        try:
            if not source.startswith(f"{layer}/") or ".." in source.split("/"):
                raise BuildError("bad-link", f"source {source!r} is not under {layer}/")
            gpkg = work / "delivery.gpkg"
            blobs.download("sources", source, gpkg)
            report = build(layer, load_id, gpkg, link, work)
            report["source"], report["sourceDigest"] = source, sha256_of(gpkg)
            if (work / "staff.pmtiles").exists():
                blobs.upload("tiles", f"{prefix}/staff.pmtiles", work / "staff.pmtiles")
            blobs.upload("builds", f"{prefix}/features.ndjson", work / "features.ndjson")
        except BuildError as e:
            log.warning("load %s refused: %s", load_id, e)
            report = {"ok": False, "layer": layer, "loadId": load_id, "source": source,
                      "error": {"code": e.code, "message": e.message}}
        # Written last: its presence tells the commit that every other output is complete.
        blobs.write("builds", f"{prefix}/report.json", json.dumps(report).encode())
    return "built" if report["ok"] else "refused"


def run_once(build_queue, poison, commit_queue, blobs):
    """Take one message and settle it. Returns the outcome, "empty" when the queue had none."""
    msg = build_queue.receive_message(visibility_timeout=VISIBILITY_SECONDS)
    if msg is None:
        log.info("queue empty")
        return "empty"
    try:
        load_id = json.loads(msg.content)["loadId"]
    except (ValueError, KeyError, TypeError):
        load_id = None
    if not isinstance(load_id, str) or not LOAD_ID.match(load_id) or msg.dequeue_count >= POISON_AT:
        return to_poison(build_queue, poison, msg, f"after {msg.dequeue_count} dequeues")
    layer, link = find_link(blobs, load_id)
    if layer is None:
        return to_poison(build_queue, poison, msg, "no link.json")
    outcome = build_load(blobs, layer, load_id, link)
    commit_queue.send_message(json.dumps({"loadId": load_id}))
    build_queue.delete_message(msg)
    log.info("settled %s %s: %s", layer, load_id, outcome)
    return outcome


def to_poison(build_queue, poison, msg, why):
    poison.send_message(msg.content)
    build_queue.delete_message(msg)
    log.error("[map-build] poison %s: %s", msg.content[:200], why)
    return "poison"


class Blobs:
    """The map account, as the job's managed identity."""

    def __init__(self, account, credential):
        from azure.storage.blob import BlobServiceClient
        self.svc = BlobServiceClient(f"https://{account}.blob.core.windows.net", credential=credential)

    def list(self, container, prefix):
        """[(name, size)] of the blobs under prefix."""
        return [(b.name, b.size) for b in
                self.svc.get_container_client(container).list_blobs(name_starts_with=prefix)]

    def read(self, container, name):
        from azure.core.exceptions import ResourceNotFoundError
        try:
            return self.svc.get_blob_client(container, name).download_blob().readall()
        except ResourceNotFoundError:
            return None

    def download(self, container, name, path):
        with open(path, "wb") as f:
            self.svc.get_blob_client(container, name).download_blob().readinto(f)

    def upload(self, container, name, path):
        with open(path, "rb") as f:
            self.svc.get_blob_client(container, name).upload_blob(f, overwrite=True)

    def write(self, container, name, data):
        self.svc.get_blob_client(container, name).upload_blob(data, overwrite=True)


def clients_from_env(mode):
    from azure.identity import ManagedIdentityCredential
    from azure.storage.queue import QueueClient

    credential = ManagedIdentityCredential(client_id=os.environ.get("AZURE_CLIENT_ID"))
    url = f"https://{os.environ['MAP_QUEUE_ACCOUNT']}.queue.core.windows.net"
    if mode == "import":
        queues = [QueueClient(url, name, credential=credential) for name in IMPORT_QUEUES]
    else:
        queues = [QueueClient(url, name, credential=credential)
                  for name in ("map-build", "map-build-poison", "map-commit")]
    return (*queues, Blobs(os.environ["MAP_STORAGE_ACCOUNT"], credential))


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if os.environ.get("APPLICATIONINSIGHTS_CONNECTION_STRING"):
        from azure.monitor.opentelemetry import configure_azure_monitor
        configure_azure_monitor(logger_name=log.name)
    missing = [n for n in ("MAP_QUEUE_ACCOUNT", "MAP_STORAGE_ACCOUNT") if not os.environ.get(n)]
    if missing:
        log.error("not set: %s", ", ".join(missing))
        return 2
    mode = os.environ.get("MAP_JOB_MODE") or "build"
    if mode not in ("build", "import"):
        log.error("unknown MAP_JOB_MODE %r", mode)
        return 2
    try:
        if mode == "import":
            from imports import ImportStore, run_import_once
            queue, poison, done, blobs = clients_from_env(mode)
            run_import_once(queue, poison, done, ImportStore(blobs))
        else:
            run_once(*clients_from_env(mode))
    except Exception as e:                                        # noqa: BLE001
        # The message stays; it reappears after the visibility timeout and poisons at POISON_AT.
        log.error("runner fault: %s", e, exc_info=True)
        return 1
    finally:
        if os.environ.get("APPLICATIONINSIGHTS_CONNECTION_STRING"):
            from opentelemetry._logs import get_logger_provider
            get_logger_provider().force_flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
