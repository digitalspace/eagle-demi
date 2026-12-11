import json
import shutil
from types import SimpleNamespace

import job


class Queue:
    def __init__(self, *contents):
        self.messages = [SimpleNamespace(content=c, dequeue_count=1) for c in contents]
        self.sent = []

    def receive_message(self, visibility_timeout):
        return self.messages[0] if self.messages else None

    def delete_message(self, msg):
        self.messages.remove(msg)

    def send_message(self, content):
        self.sent.append(content)


class Blobs:
    def __init__(self, files):
        self.files = dict(files)

    def read(self, container, name):
        data = self.files.get((container, name))
        return data if data is None or isinstance(data, bytes) else data.read_bytes()

    def download(self, container, name, path):
        shutil.copyfile(self.files[(container, name)], path)

    def upload(self, container, name, path):
        self.files[(container, name)] = path.read_bytes()

    def write(self, container, name, data):
        self.files[(container, name)] = data


def run(eao_gpkg, eao_link):
    blobs = Blobs({
        ("builds", "eao-project-features/load-1/link.json"): json.dumps(eao_link).encode(),
        ("sources", eao_link["source"]): eao_gpkg,
    })
    build_q, poison, commit = Queue('{"loadId": "load-1"}'), Queue(), Queue()
    outcome = job.run_once(build_q, poison, commit, blobs)
    return outcome, build_q, commit, blobs


def test_finished_build_puts_one_load_id_on_map_commit(eao_gpkg, eao_link):
    outcome, build_q, commit, blobs = run(eao_gpkg, eao_link)
    assert outcome == "built"
    assert [json.loads(m) for m in commit.sent] == [{"loadId": "load-1"}]
    assert build_q.messages == []
    assert ("tiles", "eao-project-features/load-1/staff.pmtiles") in blobs.files


def test_refused_delivery_still_reports_and_reaches_map_commit(eao_gpkg, eao_link):
    outcome, _, commit, blobs = run(eao_gpkg, {**eao_link, "source": "other-layer/abc/x.gpkg"})
    report = json.loads(blobs.files[("builds", "eao-project-features/load-1/report.json")])
    assert outcome == "refused"
    assert report["error"]["code"] == "bad-link"
    assert len(commit.sent) == 1
