"""Import mode against synthetic uploads. The only network peer is a local server that records requests."""
import http.server
import json
import math
import stat
import subprocess
import threading
import zipfile
from types import SimpleNamespace

import pytest
import shapely
from shapely.geometry import shape

import imports
from conftest import square
from fakes import Blobs, Queue

IMPORT_ID = "3f2b8c1e-5d4a-4b6f-9e0d-1a2b3c4d5e6f"
MESSAGE = json.dumps({"importId": IMPORT_ID, "userId": "user-1"})


def point(lon, lat, **props):
    return {"type": "Feature", "properties": props, "geometry": {"type": "Point", "coordinates": [lon, lat]}}


def geojson(path, features):
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}))
    return path


def run(upload, blobs=None):
    blobs = blobs or Blobs({("imports", f"{IMPORT_ID}/source/{upload.name}"): upload})
    r = SimpleNamespace(queue=Queue(MESSAGE), poison=Queue(), done=Queue(), blobs=blobs)
    r.outcome = imports.run_import_once(r.queue, r.poison, r.done, imports.ImportStore(blobs))
    r.message = json.loads(r.done.sent[-1]) if r.done.sent else None
    return r


def fgb_features(data, tmp_path):
    fgb = tmp_path / "out.fgb"
    fgb.write_bytes(data)
    # Without the option GDAL parses JSON text back into a list, which would hide how the value is stored.
    out = subprocess.run(["ogr2ogr", "-f", "GeoJSON", "-lco", "AUTODETECT_JSON_STRINGS=NO", "/vsistdout/", str(fgb)],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)["features"]


def fgb_index_values(data, tmp_path):
    return sorted(f["properties"][imports.INDEX_FIELD] for f in fgb_features(data, tmp_path))


@pytest.fixture
def server():
    """A local HTTP server; `hits` lists every path anything asked it for."""
    hits = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"type": "FeatureCollection",
                                         "features": [point(-123.0, 49.0)]}).encode())

        def log_message(self, *args):
            pass

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield SimpleNamespace(url=f"http://127.0.0.1:{httpd.server_port}", hits=hits)
    httpd.shutdown()
    httpd.server_close()


def test_valid_geojson_writes_tiles_and_features_and_reports_ready(tmp_path):
    upload = geojson(tmp_path / "sites.geojson", [
        {"type": "Feature", "properties": {"name": "a"}, "geometry": square(-123.0, 49.0)},
        point(-122.5, 49.5, name="b"),
    ])
    r = run(upload)
    assert {k: r.message[k] for k in ("importId", "userId", "status")} == {
        "importId": IMPORT_ID, "userId": "user-1", "status": "ready"}
    assert r.message["counts"]["features"] == 2
    assert ("imports", f"{IMPORT_ID}/tiles.pmtiles") in r.blobs.files
    assert fgb_index_values(r.blobs.files[("imports", f"{IMPORT_ID}/features.fgb")], tmp_path) == [0, 1]
    assert {container for container, _ in r.blobs.files} == {"imports"}
    assert r.queue.messages == []


def test_every_imported_point_is_in_the_lowest_zoom_tiles(tmp_path):
    r = run(geojson(tmp_path / "wells.geojson", [point(-127.0 + i, 50.0 + i * 0.5) for i in range(5)]))
    pmtiles = tmp_path / "tiles.pmtiles"
    pmtiles.write_bytes(r.blobs.files[("imports", f"{IMPORT_ID}/tiles.pmtiles")])
    out = subprocess.run(["tippecanoe-decode", "-Z", "0", "-z", "0", str(pmtiles)],
                         check=True, capture_output=True, text=True).stdout
    [tile] = json.loads(out)["features"]
    assert sorted(f["properties"][imports.INDEX_FIELD] for f in tile["features"][0]["features"]) == [0, 1, 2, 3, 4]


@pytest.mark.parametrize("value", [
    ["road", "bridge"], [1, 2], [1.5, 2.25], [True, False], ["Côte", 1, None], {"kind": "road", "lanes": 2},
], ids=["text", "whole", "decimal", "true-false", "mixed", "object"])
def test_list_or_object_value_is_kept_as_json_text(tmp_path, value):
    r = run(geojson(tmp_path / "sites.geojson", [point(-120.4, 52.25, name="site", tags=value)]))
    assert r.message["status"] == "ready"
    [feature] = fgb_features(r.blobs.files[("imports", f"{IMPORT_ID}/features.fgb")], tmp_path)
    assert feature["properties"]["tags"] == json.dumps(value, ensure_ascii=False, separators=(",", ":"))


@pytest.mark.parametrize("writer", ["write_tiles", "write_fgb"])
def test_file_the_writers_refuse_fails_on_the_first_run_with_fixed_text(tmp_path, monkeypatch, writer):
    def refuse(*args, **kwargs):
        raise RuntimeError("tool output")

    monkeypatch.setattr(imports, writer, refuse)
    r = run(geojson(tmp_path / "sites.geojson", [point(-123.0, 49.0)]))
    assert (r.message["status"], r.message["reason"]) == ("failed", "cannot-build")
    assert "tool output" not in r.message["message"]
    assert r.queue.messages == []


def test_repeat_message_resends_the_result_and_leaves_served_outputs_alone(tmp_path):
    first = run(geojson(tmp_path / "sites.geojson", [point(-123.0, 49.0)]))
    first.blobs.files[("imports", f"{IMPORT_ID}/tiles.pmtiles")] = b"being served"
    repeat = run(None, blobs=first.blobs)
    assert repeat.message == first.message
    assert first.blobs.files[("imports", f"{IMPORT_ID}/tiles.pmtiles")] == b"being served"


def zipped_shapefile(tmp_path, extra=(), leave_out=()):
    """roads.zip with two points stored in BC Albers, plus `extra` member names, less `leave_out` suffixes."""
    src = geojson(tmp_path / "in.geojson", [point(-123.0, 49.0), point(-124.0, 50.0)])
    shp_dir = tmp_path / "shp"
    shp_dir.mkdir()
    subprocess.run(["ogr2ogr", "-f", "ESRI Shapefile", "-s_srs", "EPSG:4326", "-t_srs", "EPSG:3005",
                    str(shp_dir / "roads.shp"), str(src)], check=True, capture_output=True)
    upload = tmp_path / "roads.zip"
    with zipfile.ZipFile(upload, "w") as zf:
        for part in shp_dir.iterdir():
            if part.suffix not in leave_out:
                zf.write(part, f"roads/{part.name}")
        for name in extra:
            zf.writestr(name, b"\x00\x05\x16\x07" + b"\x00" * 60)
    return upload


def test_zipped_shapefile_in_bc_albers_is_imported(tmp_path):
    r = run(zipped_shapefile(tmp_path))
    assert (r.message["status"], r.message["counts"]["features"]) == ("ready", 2)


def test_zip_from_macos_compress_ignores_its_appledouble_copies(tmp_path):
    r = run(zipped_shapefile(tmp_path, extra=["__MACOSX/roads/._roads.shp", "roads/._roads.shp"]))
    assert (r.message["status"], r.message["counts"]["features"]) == ("ready", 2)


def test_zipped_shapefile_with_no_shx_is_imported(tmp_path):
    r = run(zipped_shapefile(tmp_path, leave_out=[".shx"]))
    assert (r.message["status"], r.message["counts"]["features"]) == ("ready", 2)


def test_vrt_saved_as_geojson_is_refused_and_fetches_nothing(tmp_path, server):
    upload = tmp_path / "sites.geojson"
    upload.write_text(f"""<OGRVRTDataSource><OGRVRTLayer name="sites">
      <SrcDataSource>{server.url}/sites.geojson</SrcDataSource>
    </OGRVRTLayer></OGRVRTDataSource>""")
    r = run(upload)
    assert server.hits == []
    assert (r.message["status"], r.message["reason"]) == ("failed", "unreadable-file")


def test_kml_network_link_makes_no_request(tmp_path, server):
    upload = tmp_path / "sites.kml"
    upload.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
  <Placemark><name>site</name><Point><coordinates>-123.0,49.0</coordinates></Point></Placemark>
  <NetworkLink><name>more</name><Link><href>{server.url}/more.kml</href></Link></NetworkLink>
</Document></kml>""")
    r = run(upload)
    assert r.message["status"] == "ready"
    assert server.hits == []


@pytest.mark.parametrize("member, mode", [
    ("../roads.shp", stat.S_IFREG | 0o644), ("roads.shp", stat.S_IFLNK | 0o777)])
def test_zip_member_that_climbs_out_or_links_is_refused(tmp_path, member, mode):
    upload = tmp_path / "roads.zip"
    info = zipfile.ZipInfo(member)
    info.external_attr = mode << 16
    with zipfile.ZipFile(upload, "w") as zf:
        zf.writestr(info, "/etc/passwd")
    r = run(upload)
    assert (r.message["status"], r.message["reason"]) == ("failed", "unsafe-zip-member")


def test_one_feature_over_the_cap_fails_with_a_named_reason(tmp_path):
    features = [point(-123.0 + i * 1e-5, 49.0) for i in range(imports.MAX_FEATURES + 1)]
    r = run(geojson(tmp_path / "many.geojson", features))
    assert (r.message["status"], r.message["reason"]) == ("failed", "too-many-features")
    assert (("imports", f"{IMPORT_ID}/tiles.pmtiles") in r.blobs.files) is False


@pytest.mark.parametrize("features", [
    [point(10.0, 50.0), point(-100.0, 40.0)], [point(49.0, -123.0)]], ids=["elsewhere", "lat-lon-swapped"])
def test_layer_wholly_outside_bc_fails_with_a_named_reason(tmp_path, features):
    r = run(geojson(tmp_path / "far.geojson", features))
    assert (r.message["status"], r.message["reason"]) == ("failed", "outside-bc")
    assert (("imports", f"{IMPORT_ID}/tiles.pmtiles") in r.blobs.files) is False


def test_feature_off_the_globe_is_dropped_and_left_out_of_the_bounds(tmp_path):
    r = run(geojson(tmp_path / "swapped.geojson", [point(49.0, -123.0), point(-123.0, 49.0)]))
    assert r.message["status"] == "ready"
    assert r.message["counts"] == {"features": 1, "dropped": 1, "repaired": 0}
    assert r.message["bounds"] == [-123.0, 49.0, -123.0, 49.0]


def test_layer_partly_outside_bc_keeps_every_feature(tmp_path):
    r = run(geojson(tmp_path / "border.geojson", [point(-100.0, 40.0, name="away"), point(-123.0, 49.0, name="home")]))
    assert r.message["status"] == "ready"
    assert r.message["counts"] == {"features": 2, "dropped": 0, "repaired": 0}
    assert r.message["bounds"] == [-123.0, 40.0, -100.0, 49.0]
    names = {f["properties"]["name"] for f in fgb_features(r.blobs.files[("imports", f"{IMPORT_ID}/features.fgb")], tmp_path)}
    assert names == {"away", "home"}


def test_imported_line_that_retraces_itself_gets_a_query_copy_with_no_doubled_edge(tmp_path):
    retrace = {"type": "LineString", "coordinates": [[-123.0, 49.0], [-122.99, 49.0], [-123.0, 49.0], [-123.0, 49.01]]}
    r = run(geojson(tmp_path / "route.geojson", [{"type": "Feature", "properties": {}, "geometry": retrace}]))
    [feature] = fgb_features(r.blobs.files[("imports", f"{IMPORT_ID}/features.fgb")], tmp_path)
    query = shape(feature["geometry"])
    assert r.message["status"] == "ready"
    assert math.isclose(query.length, shapely.unary_union(query).length, rel_tol=1e-9)
    assert query.equals(shape(retrace))
