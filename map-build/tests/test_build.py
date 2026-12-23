import json
import math

import pytest
import shapely
from conftest import LAST_CHANGE, archive_features, eao, eao_layers, pip, square, write_gpkg
from shapely.geometry import shape

from build import BuildError, build

LOAD = "load-1"


def read_rows(out):
    return {r["sourceId"]: r for r in map(json.loads, (out / "features.ndjson").read_text().splitlines())}


@pytest.fixture
def built(eao_gpkg, eao_link, tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    report = build("eao-project-features", LOAD, eao_gpkg, eao_link, out)
    rows = read_rows(out)
    return report, rows, archive_features(out / "staff.pmtiles")


def test_unmatched_track_id_is_dropped_and_listed_by_value(built):
    report, rows, _ = built
    assert "P5" not in rows
    assert report["counts"]["unmatched"] == 1
    assert {"code": "unmatched-track-id", "trackId": "999", "count": 1} in report["warnings"]


def test_row_id_carries_layer_load_and_source_id(built):
    _, rows, _ = built
    assert rows["P2"]["id"] == f"eao-project-features:{LOAD}:P2"
    assert rows["P2"]["projectId"] == "proj-101"


def test_sensitive_row_is_in_the_archive_at_level_2(built):
    _, rows, tiles = built
    assert rows["P2"]["level"] == 2
    assert {t.get("sensitive") for t in tiles if t["id"] == "P2"} == {True}


def test_level_1_rows_are_in_no_archive(built):
    report, rows, tiles = built
    assert rows["P4"]["level"] == 1
    assert "P4" not in {t["id"] for t in tiles}
    assert "proj-202" not in report["archive"]["projects"]


def test_bow_tie_is_counted_as_repaired(built):
    report, _, _ = built
    assert report["counts"]["repaired"] == 1
    assert {"code": "repaired-geometry", "sourceId": "P6"} in report["warnings"]


def test_sensitive_and_adjusted_row_is_a_warning(built):
    report, _, _ = built
    assert [w["sourceId"] for w in report["warnings"] if w["code"] == "sensitive-and-adjusted"] == ["P3"]


def test_source_updated_at_is_the_geopackage_last_change(built):
    report, _, _ = built
    assert report["sourceUpdatedAt"] == LAST_CHANGE


def test_point_row_reads_the_point_layer_column_names(tmp_path, eao_link):
    gpkg = write_gpkg(tmp_path / "eao.gpkg", eao_layers(
        [eao("P1", "101", square(-123.0, 49.0))], Project_Na="Point project", Sub_catego="Amendment",
        Amendment="3", Sensitive_="Yes", Source_of_="Proponent", GIS_Adjust="Yes",
        GIS_Commen="Moved to the road", Date_recei="2024-05-01"))
    build("eao-project-features", LOAD, gpkg, eao_link, tmp_path)
    point = read_rows(tmp_path)["T1"]
    expected = {
        "sourceLayer": "point", "kind": "amendment", "projectName": "Point project", "subcategory": "Amendment",
        "amendmentNumber": "3", "sensitive": True, "sourceOfSpatial": "Proponent", "adjusted": True,
        "gisComment": "Moved to the road", "dateReceived": "2024-05-01"}
    assert {k: point[k] for k in expected} == expected


def test_missing_field_fails_with_a_named_error(tmp_path, eao_link):
    feat = eao("P1", "101", square(-123.0, 49.0))
    del feat["properties"]["GISAdjuste"]
    gpkg = write_gpkg(tmp_path / "eao.gpkg", eao_layers([feat]))
    with pytest.raises(BuildError) as e:
        build("eao-project-features", LOAD, gpkg, eao_link, tmp_path)
    assert (e.value.code, e.value.message) == ("missing-field", "EAOPoly has no field GISAdjuste")


def test_duplicate_footprint_id_fails_the_load(tmp_path, eao_link):
    feats = [eao("P1", "101", square(-123.0, 49.0)), eao("P1", "101", square(-123.1, 49.0))]
    gpkg = write_gpkg(tmp_path / "eao.gpkg", eao_layers(feats))
    with pytest.raises(BuildError) as e:
        build("eao-project-features", LOAD, gpkg, eao_link, tmp_path)
    assert e.value.code == "duplicate-id"


def test_non_finite_area_numbers_load_as_null(tmp_path):
    feat = pip("G1", "Area one", "C1", square(-123.0, 49.0))
    feat["properties"].update(CNSLTN_AREA_LABEL="inf", FEATURE_AREA_SQM="nan")
    build("pip-consultation-areas", LOAD, write_gpkg(tmp_path / "pip.gpkg", {"FirstNationsOutlines": [feat]}),
          {}, tmp_path)
    row = json.loads((tmp_path / "features.ndjson").read_text())
    assert (row["areaLabel"], row["areaSqm"]) == (None, None)


def test_area_of_many_islands_loads_with_a_dropped_parts_warning(tmp_path):
    islands = [square(-130 + (i % 100) * 0.01, 52 + (i // 100) * 0.01, 0.001)["coordinates"]
               for i in range(1100)]
    gpkg = write_gpkg(tmp_path / "pip.gpkg", {"FirstNationsOutlines": [
        pip("G1", "Area one", "C1", {"type": "MultiPolygon", "coordinates": islands})]})
    report = build("pip-consultation-areas", LOAD, gpkg, {}, tmp_path)
    [warning] = [w for w in report["warnings"] if w["code"] == "query-parts-dropped"]
    assert report["counts"]["rows"] == 1
    assert warning["sourceId"] == "G1" and warning["count"] > 0
    assert warning["tolerance"] == read_rows(tmp_path)["G1"]["geometryTolerance"] > 0


def tile_input(workdir):
    """Features as handed to tippecanoe, by source id."""
    lines = (workdir / "tiles.geojsonl").read_text().splitlines()
    return {f["properties"]["id"]: f for f in map(json.loads, lines)}


def test_area_with_many_small_holes_loads_with_holes_filled_and_its_tile_input_feature_keeps_every_hole(tmp_path):
    holes = [square(-129.5 + (i % 100) * 0.01, 52.5 + (i // 100) * 0.01, 0.001)["coordinates"][0]
             for i in range(1100)]
    outer = square(-130.0, 52.0, 2)["coordinates"][0]
    gpkg = write_gpkg(tmp_path / "pip.gpkg", {"FirstNationsOutlines": [
        pip("G1", "Area one", "C1", {"type": "Polygon", "coordinates": [outer, *holes]})]})
    report = build("pip-consultation-areas", LOAD, gpkg, {}, tmp_path)
    [warning] = [w for w in report["warnings"] if w["code"] == "query-holes-filled"]
    row = read_rows(tmp_path)["G1"]
    assert report["counts"]["rows"] == 1
    assert warning == {"code": "query-holes-filled", "sourceId": "G1",
                       "count": 1100 - (len(row["geometry"]["coordinates"]) - 1),
                       "tolerance": row["geometryTolerance"]}
    assert warning["count"] > 0 and warning["tolerance"] > 0
    assert len(tile_input(tmp_path)["G1"]["geometry"]["coordinates"]) - 1 == 1100


def test_footprint_line_that_retraces_itself_has_no_doubled_edge_and_its_tile_input_feature_is_as_delivered(
        tmp_path, eao_link):
    delivered = [[-123.0, 49.1], [-122.9, 49.1], [-123.0, 49.1], [-123.0, 49.2]]
    layers = eao_layers([eao("P1", "101", square(-123.0, 49.0))])
    layers["EAOLine"][0]["geometry"] = {"type": "LineString", "coordinates": delivered}
    build("eao-project-features", LOAD, write_gpkg(tmp_path / "eao.gpkg", layers), eao_link, tmp_path)
    query = shape(read_rows(tmp_path)["L1"]["geometry"])
    tile = tile_input(tmp_path)["L1"]["geometry"]
    assert math.isclose(query.length, shapely.unary_union(query).length, rel_tol=1e-9)
    # The GeoPackage holds BC Albers, so the delivered line is the one the build read back in EPSG:4326.
    [read] = [json.loads(f)["geometry"] for f in (tmp_path / "EAOLine.geojsonl").read_text().splitlines()]
    assert tile["type"] == "LineString" and len(tile["coordinates"]) == len(delivered)
    assert tile["coordinates"] == [pytest.approx(p, abs=1e-9) for p in read["coordinates"]]


def test_consultation_area_contacts_stay_out_of_the_archive(tmp_path):
    area = square(-123.0, 49.0)
    gpkg = write_gpkg(tmp_path / "pip.gpkg", {"FirstNationsOutlines": [
        pip("G1", "Area one ", "C1", area), pip("G1", "Area one ", "C2", area)]})
    report = build("pip-consultation-areas", LOAD, gpkg, {}, tmp_path)
    rows = [json.loads(line) for line in (tmp_path / "features.ndjson").read_text().splitlines()]
    tiles = archive_features(tmp_path / "staff.pmtiles")
    assert [c["contactGuid"] for c in rows[0]["contacts"]] == ["C1", "C2"]
    assert {tuple(sorted(t.items())) for t in tiles} == {(("id", "G1"), ("label", "Area one "))}
    assert report["counts"]["rows"] == 1
