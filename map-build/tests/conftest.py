"""Synthetic GeoPackages for the build tests. No real footprint, area or contact data."""
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from specs import EAO_FIELDS, PIP_CONTACT_FIELDS, PIP_FIELDS  # noqa: E402

LAST_CHANGE = "2026-11-30T17:45:00.000Z"

# The real EAOPoint columns, written out rather than derived from specs so a wrong mapping fails.
POINT_FIELDS = ("TrackID", "Project_Na", "Proponent", "Category", "Sub_catego", "Component", "Amendment",
                "Label", "Comment", "Sensitive_", "Data_restr", "Source_of_", "GIS_Adjust", "GIS_Commen",
                "Date_recei")


def square(lon, lat, size=0.01, clockwise=False):
    ring = [[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]
    return {"type": "Polygon", "coordinates": [ring[::-1] if clockwise else ring]}


def eao(gid, track_id, geom, **over):
    props = {f: "" for f in EAO_FIELDS}
    props.update(GlobalID=gid, TrackID=track_id, Label=f"label {gid}", Category="Application",
                 Component="Project component", Sensitived="No", GISAdjuste="No", Footprint="No")
    props.update(over)
    return {"type": "Feature", "properties": props, "geometry": geom}


def pip(guid, name, contact, geom):
    props = {f: "" for f in PIP_FIELDS + tuple(PIP_CONTACT_FIELDS)}
    props.update(CNSLTN_AREA_GUID=guid, CNSLTN_AREA_NAME=name, CONTACT_GUID=contact,
                 CONTACT_NAME=f"Contact {contact}", CONTACT_PHONE_NUMBER="555-0100")
    return {"type": "Feature", "properties": props, "geometry": geom}


def write_gpkg(path, layers, last_change=LAST_CHANGE):
    """layers: {name: [feature, ...]}, written in BC Albers so the build must reproject."""
    for i, (name, feats) in enumerate(layers.items()):
        src = path.parent / f"{name}.geojson"
        src.write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
        args = ["ogr2ogr", "-f", "GPKG", "-s_srs", "EPSG:4326", "-t_srs", "EPSG:3005", "-nln", name,
                "-nlt", "GEOMETRY"]
        subprocess.run([*args, *(["-update"] if i else []), str(path), str(src)], check=True,
                       capture_output=True)
    con = sqlite3.connect(path)
    con.execute("UPDATE gpkg_contents SET last_change = ?", (last_change,))
    con.commit()
    con.close()
    return path


def archive_features(pmtiles):
    """Properties of every feature in every tile of the archive."""
    out = subprocess.run(["tippecanoe-decode", str(pmtiles)], check=True, capture_output=True, text=True)
    tiles = json.loads(out.stdout)["features"]
    return [f["properties"] for tile in tiles for layer in tile["features"] for f in layer["features"]]


@pytest.fixture
def eao_gpkg(tmp_path):
    poly = [
        eao("P1", "101", square(-123.0, 49.0)),
        eao("P2", "0101", square(-123.1, 49.0), Sensitived="Yes"),
        eao("P3", "101", square(-123.2, 49.0), Sensitived="Yes", GISAdjuste="Yes"),
        eao("P4", "202", square(-123.3, 49.0)),
        eao("P5", "999", square(-123.4, 49.0)),
        eao("P6", "101", {"type": "Polygon", "coordinates": [
            [[-123.5, 49.0], [-123.49, 49.01], [-123.49, 49.0], [-123.5, 49.01], [-123.5, 49.0]]]}),
    ]
    return write_gpkg(tmp_path / "eao.gpkg", eao_layers(poly))


def eao_point(gid, track_id, geom, **over):
    """EAOPoint as delivered: its own column names and no Footprint."""
    props = {f: "" for f in POINT_FIELDS}
    props.update(GlobalID=gid, TrackID=track_id, Label=f"label {gid}", Category="Application",
                 Component="Project component", Sensitive_="No", GIS_Adjust="No")
    props.update(over)
    return {"type": "Feature", "properties": props, "geometry": geom}


def eao_layers(poly, **point):
    """The three EAO classes: the given polygons plus one line and one point (`point` overrides its fields)."""
    line = eao("L1", "101", {"type": "LineString", "coordinates": [[-123.0, 49.1], [-122.9, 49.1]]},
               GlobalID_1="L1")
    del line["properties"]["Footprint"]
    return {"EAOPoly": poly, "EAOLine": [line],
            "EAOPoint": [eao_point("T1", "101", {"type": "Point", "coordinates": [-123.0, 49.2]}, **point)]}


@pytest.fixture
def eao_link():
    return {"source": "eao-project-features/abc/eao.gpkg", "projects": {
        "101": {"projectId": "proj-101", "level": 4},
        "202": {"projectId": "proj-202", "level": 1},
    }}
