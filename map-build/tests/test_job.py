import json
from types import SimpleNamespace

import job
from fakes import Blobs, Queue


def run(eao_gpkg, eao_link, dequeue_count=1):
    blobs = Blobs({
        ("builds", "eao-project-features/load-1/link.json"): json.dumps(eao_link).encode(),
        ("sources", eao_link["source"]): eao_gpkg,
    })
    r = SimpleNamespace(build=Queue('{"loadId": "load-1"}', dequeue_count=dequeue_count), poison=Queue(),
                        commit=Queue(), blobs=blobs)
    r.outcome = job.run_once(r.build, r.poison, r.commit, blobs)
    r.report = json.loads(blobs.read("builds", "eao-project-features/load-1/report.json") or "null")
    return r


def test_finished_build_puts_one_load_id_on_map_commit(eao_gpkg, eao_link):
    r = run(eao_gpkg, eao_link)
    assert r.outcome == "built"
    assert [json.loads(m) for m in r.commit.sent] == [{"loadId": "load-1"}]
    assert r.build.messages == []
    assert ("tiles", "eao-project-features/load-1/staff.pmtiles") in r.blobs.files


def test_refused_delivery_still_reports_and_reaches_map_commit(eao_gpkg, eao_link):
    r = run(eao_gpkg, {**eao_link, "source": "other-layer/abc/x.gpkg"})
    assert (r.outcome, r.report["error"]["code"]) == ("refused", "bad-link")
    assert len(r.commit.sent) == 1


def test_source_climbing_out_of_its_layer_is_refused(eao_gpkg, eao_link):
    r = run(eao_gpkg, {**eao_link, "source": "eao-project-features/../other-layer/x.gpkg"})
    assert r.outcome == "refused"


def test_third_delivery_goes_to_poison_without_building(eao_gpkg, eao_link):
    r = run(eao_gpkg, eao_link, dequeue_count=job.POISON_AT)
    assert r.outcome == "poison"
    assert r.poison.sent == ['{"loadId": "load-1"}']
    assert (r.commit.sent, r.report) == ([], None)
