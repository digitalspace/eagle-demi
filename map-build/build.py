"""Build one load: a scanned GeoPackage in; rows, report and the staff archive out."""
import collections
import datetime as dt
import hashlib
import json
import sqlite3
import subprocess
from pathlib import Path

import geometry
from shapely.geometry import mapping
from specs import SPECS, STAFF_LEVEL, pip_contact, text

TILE_MIN_ZOOM = 0
TILE_MAX_ZOOM = 12


class BuildError(Exception):
    """The delivery cannot be loaded. The code and message go to the uploader in report.json."""

    def __init__(self, code, message):
        super().__init__(f"{code}: {message}")
        self.code, self.message = code, message


def read_contents(path):
    """{table: (last_change, [column names])} from the GeoPackage's own catalogue."""
    try:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            tables = con.execute("SELECT table_name, last_change FROM gpkg_contents").fetchall()
            return {t: (changed, [r[0] for r in con.execute("SELECT name FROM pragma_table_info(?)", (t,))])
                    for t, changed in tables}
        finally:
            con.close()
    except sqlite3.DatabaseError as e:
        raise BuildError("not-a-geopackage", str(e)) from e


def check_fields(spec, contents):
    for source in spec.sources:
        if source.name not in contents:
            raise BuildError("missing-layer", f"layer {source.name} is not in the GeoPackage")
        columns = contents[source.name][1]
        for field in (source.id_field, *source.fields):
            if field not in columns:
                raise BuildError("missing-field", f"{source.name} has no field {field}")


def read_features(path, layer, out, driver="GPKG"):
    """Features of one layer in EPSG:4326, read by the named GDAL driver only, staged in `out`."""
    run = subprocess.run(
        ["ogr2ogr", "-if", driver, "-f", "GeoJSONSeq", "-t_srs", "EPSG:4326", "-dim", "XY",
         str(out), str(path), layer],
        capture_output=True, text=True, check=False)
    if run.returncode != 0:
        raise BuildError("unreadable-layer", f"{layer}: {run.stderr.strip()[-500:]}")
    with out.open() as f:
        for line in f:
            if line.strip():
                yield json.loads(line)


def track_key(value):
    s = text(value) or ""
    return str(int(s)) if s.isdigit() else s


def content_hash(row):
    stable = {k: v for k, v in row.items() if k not in ("id", "loadId", "contentHash")}
    return hashlib.sha256(json.dumps(stable, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def grouped(spec, gpkg, workdir):
    """(source layer, source id, properties, geometry, contacts) per row. PIP rows arrive once per area
    and contact, so they fold to one row per area carrying the first row's shape."""
    rows = {}
    for source in spec.sources:
        for f in read_features(gpkg, source.name, workdir / f"{source.name}.geojsonl"):
            props = f.get("properties") or {}
            sid = text(props.get(source.id_field))
            if sid is None:
                yield source, None, props, f.get("geometry"), []
                continue
            if sid in rows:
                if spec.linked:
                    raise BuildError("duplicate-id", f"{source.name} id {sid} appears twice")
                rows[sid][4].append(pip_contact(props))
                continue
            rows[sid] = [source, sid, props, f.get("geometry"), [] if spec.linked else [pip_contact(props)]]
    for row in rows.values():
        yield tuple(row)


def build(layer, load_id, gpkg, link, workdir):
    """Writes features.ndjson and staff.pmtiles into workdir. Returns the report dict."""
    spec = SPECS[layer]
    contents = read_contents(gpkg)
    check_fields(spec, contents)
    projects = link.get("projects") or {}
    warnings, unmatched = [], collections.Counter()
    rows, tiles = [], []
    counts = collections.Counter()
    per_project = collections.Counter()

    for source, sid, props, geojson, contacts in grouped(spec, gpkg, Path(workdir)):
        counts["sourceRows"] += 1
        if sid is None:
            warnings.append({"code": "missing-id", "layer": source.name})
            counts["dropped"] += 1
            continue
        row = {"id": f"{layer}:{load_id}:{sid}", "layer": layer, "loadId": load_id, "sourceId": sid}
        level = STAFF_LEVEL
        if spec.linked:
            track_id = track_key(props.get("TrackID"))
            target = projects.get(track_id)
            if target is None:
                unmatched[track_id] += 1
                counts["dropped"] += 1
                continue
            level = min(int(target["level"]), STAFF_LEVEL)
            row.update(projectId=target["projectId"], trackId=track_id)
        try:
            full, repaired = geometry.normalise(geojson)
            query, tolerance, parts_dropped, holes_filled = geometry.fit_query_geometry(full)
        except geometry.GeometryError as e:
            warnings.append({"code": "bad-geometry", "sourceId": sid, "message": str(e)})
            counts["dropped"] += 1
            continue
        if repaired:
            counts["repaired"] += 1
            warnings.append({"code": "repaired-geometry", "sourceId": sid})
        if parts_dropped:
            warnings.append({"code": "query-parts-dropped", "sourceId": sid, "count": parts_dropped,
                             "tolerance": tolerance})
        if holes_filled:
            warnings.append({"code": "query-holes-filled", "sourceId": sid, "count": holes_filled,
                             "tolerance": tolerance})
        row.update(spec.row_fields(props, source), level=level)
        if row.get("sensitive") and row.get("adjusted"):
            warnings.append({"code": "sensitive-and-adjusted", "sourceId": sid})
        if not spec.linked:
            row["contacts"] = contacts
        row.update(geometry=mapping(query), geometryTolerance=tolerance,
                   bbox=[round(v, 7) for v in full.bounds])
        row["contentHash"] = content_hash(row)
        rows.append(row)
        counts["rows"] += 1
        if row.get("projectId"):
            per_project[row["projectId"]] += 1
        if level >= STAFF_LEVEL:
            tiles.append({"type": "Feature", "geometry": mapping(full),
                          "properties": {"id": sid, **{k: row.get(k) for k in spec.tile_fields}}})

    if not rows:
        raise BuildError("no-features", "no row could be loaded")
    for track_id, n in sorted(unmatched.items()):
        warnings.append({"code": "unmatched-track-id", "trackId": track_id, "count": n})

    workdir = Path(workdir)
    with (workdir / "features.ndjson").open("w") as f:
        for row in rows:
            f.write(json.dumps(row, separators=(",", ":")) + "\n")
    archive_projects = sorted({f["properties"].get("projectId") for f in tiles} - {None})
    if tiles:
        write_tiles(layer, tiles, workdir)
    boxes = [r["bbox"] for r in rows if r["level"] >= STAFF_LEVEL]
    bounds = [min(b[0] for b in boxes), min(b[1] for b in boxes),
              max(b[2] for b in boxes), max(b[3] for b in boxes)] if boxes else None
    largest = per_project.most_common(1)
    return {
        "ok": True,
        "layer": layer,
        "loadId": load_id,
        "builtAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "sourceUpdatedAt": max((contents[s.name][0] or "" for s in spec.sources), default="") or None,
        "counts": {
            "sourceRows": counts["sourceRows"], "rows": counts["rows"], "archived": len(tiles),
            "dropped": counts["dropped"], "repaired": counts["repaired"], "unmatched": sum(unmatched.values()),
            "byKind": dict(collections.Counter(r["kind"] for r in rows)),
        },
        "largestProjectFeatureCount": {"projectId": largest[0][0], "count": largest[0][1]} if largest else None,
        "maxGeometryTolerance": max(r["geometryTolerance"] for r in rows),
        "archive": {
            "minZoom": TILE_MIN_ZOOM, "maxZoom": TILE_MAX_ZOOM, "bounds": bounds,
            "sourceLayers": [layer] if tiles else [], "projects": archive_projects,
        },
        "warnings": warnings,
    }


def write_tiles(layer, features, workdir, name="staff.pmtiles"):
    src = workdir / "tiles.geojsonl"
    with src.open("w") as f:
        for feat in features:
            f.write(json.dumps(feat, separators=(",", ":")) + "\n")
    # Drop rate 1 keeps every point at every zoom; tippecanoe's default thins points below the max zoom.
    run = subprocess.run(
        ["tippecanoe", "-o", str(workdir / name), "-l", layer, "-Z", str(TILE_MIN_ZOOM),
         "-z", str(TILE_MAX_ZOOM), "--drop-rate=1", "--no-feature-limit", "--no-tile-size-limit",
         "--force", "--quiet", str(src)],
        capture_output=True, text=True, check=False)
    if run.returncode != 0:
        raise RuntimeError(f"tippecanoe failed: {run.stderr.strip()[-500:]}")
