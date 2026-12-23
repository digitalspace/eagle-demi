"""Import mode: take one {importId, userId} from map-import, turn the user's scanned file into tiles.pmtiles
and features.fgb under imports/<importId>/, and put the outcome on map-import-done."""
import json
import logging
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path

import geometry
from build import BuildError, read_features, write_tiles
from job import POISON_AT, VISIBILITY_SECONDS, to_poison
from shapely.geometry import box, mapping

log = logging.getLogger("map-build")

CONTAINER = "imports"
IMPORT_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MAX_USER_ID = 256
MAX_SOURCE_BYTES = 50 * 1024 * 1024
MAX_UNPACKED_BYTES = 200 * 1024 * 1024
MAX_FEATURES = 50_000
# Same box as BC_BBOX in src/merge/project.js: (min lon, min lat, max lon, max lat).
BC_BBOX = box(-139.5, 47.5, -113.5, 60.5)
# A feature with a position off the globe is dropped, to match the eagle-centre browser preview,
# which rejects any such position.
GLOBE = box(-180, -90, 180, 90)
DRIVERS = {".geojson": "GeoJSON", ".json": "GeoJSON", ".kml": "KML", ".gpkg": "GPKG", ".zip": "ESRI Shapefile"}
SHAPEFILE_PARTS = (".shp", ".shx", ".dbf", ".prj", ".cpg")
TILE_LAYER = "import"
INDEX_FIELD = "featureIndex"


class ImportStore:
    """The map account narrowed to the imports container, so no import path can name another container."""

    def __init__(self, blobs):
        self._blobs = blobs

    def list(self, prefix):
        return self._blobs.list(CONTAINER, prefix)

    def read(self, name):
        return self._blobs.read(CONTAINER, name)

    def download(self, name, path):
        self._blobs.download(CONTAINER, name, path)

    def upload(self, name, path):
        self._blobs.upload(CONTAINER, name, path)

    def write(self, name, data):
        self._blobs.write(CONTAINER, name, data)


def is_macos_extra(name):
    """Finder's "Compress" adds a ._ AppleDouble copy of each file, under __MACOSX/."""
    parts = re.split(r"[/\\]", name)
    return "__MACOSX" in parts or parts[-1].startswith("._")


def unpack_shapefile(zpath, work):
    """The zip's one Shapefile set, copied out under fixed local names. Returns the .shp path."""
    try:
        with zipfile.ZipFile(zpath) as zf:
            infos = zf.infolist()
            for info in infos:
                name = info.filename
                if name.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", name) \
                        or ".." in re.split(r"[/\\]", name):
                    raise BuildError("unsafe-zip-member", f"zip member {name!r} leaves the archive")
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise BuildError("unsafe-zip-member", f"zip member {name!r} is a link")
            files = [i for i in infos if not i.is_dir() and not is_macos_extra(i.filename)]
            if sum(i.file_size for i in files) > MAX_UNPACKED_BYTES:
                raise BuildError("zip-too-large", f"unpacked size is over {MAX_UNPACKED_BYTES} bytes")
            shps = [i for i in files if i.filename.lower().endswith(".shp")]
            if len(shps) != 1:
                raise BuildError("not-one-shapefile", f"the zip holds {len(shps)} .shp files, not 1")
            stem = shps[0].filename[:-4]
            for info in files:
                ext = info.filename[len(stem):].lower()
                if info.filename[:len(stem)] == stem and ext in SHAPEFILE_PARTS:
                    with zf.open(info) as src, open(work / f"source{ext}", "wb") as dst:
                        shutil.copyfileobj(src, dst)
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, EOFError) as e:
        raise BuildError("bad-zip", f"the zip cannot be read: {e}") from e
    return work / "source.shp"


def layer_names(path, driver):
    # The browser preview reads a zip with no .shx, so this rebuilds it beside the .shp for the later reads.
    run = subprocess.run(["ogrinfo", "--config", "SHAPE_RESTORE_SHX", "YES", "-json", "-so", "-if", driver,
                          str(path)], capture_output=True, text=True, check=False)
    if run.returncode != 0:
        log.info("ogrinfo refused the file: %s", run.stderr.strip()[-500:])
        raise BuildError("unreadable-file", f"the file cannot be read as {driver}")
    names = [layer["name"] for layer in json.loads(run.stdout).get("layers", [])]
    # Layer names come from the file and go to ogr2ogr as arguments; a leading dash would read as an option.
    if any(n.startswith("-") for n in names):
        raise BuildError("bad-layer-name", "a layer name starts with '-'")
    return names


def features_of(path, layer, out, driver):
    try:
        yield from read_features(path, layer, out, driver)
    except BuildError as e:
        log.info("ogr2ogr refused layer: %s", e.message)
        raise BuildError("unreadable-file", f"layer {layer!r} cannot be read as {driver}") from e


def flat(value):
    """A list or object as JSON text, because FlatGeobuf has no list type; any other value as it is."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if isinstance(value, (list, dict)) else value


def convert(path, driver, work):
    """Writes tiles.pmtiles and features.fgb into work. Returns (counts, bounds)."""
    tiles, query_rows, boxes, dropped, repaired, in_bc, off_globe = [], [], [], 0, 0, False, False
    for n, layer in enumerate(layer_names(path, driver)):
        for f in features_of(path, layer, work / f"layer-{n}.geojsonl", driver):
            if len(tiles) + dropped >= MAX_FEATURES:
                raise BuildError("too-many-features", f"the file has more than {MAX_FEATURES} features")
            try:
                full, was_repaired = geometry.normalise(f.get("geometry"))
                if not GLOBE.covers(box(*full.bounds)):
                    off_globe = True
                    raise geometry.GeometryError("a position lies off the globe")
                query, _ = geometry.query_geometry(full)
            except geometry.GeometryError:
                dropped += 1
                continue
            in_bc = in_bc or full.intersects(BC_BBOX)
            repaired += was_repaired
            boxes.append(full.bounds)
            props = {**{k: flat(v) for k, v in (f.get("properties") or {}).items()}, INDEX_FIELD: len(tiles)}
            tiles.append({"type": "Feature", "geometry": mapping(full), "properties": props})
            query_rows.append({"type": "Feature", "geometry": mapping(query), "properties": props})
    # Like the browser preview, a file with only off-globe positions (lat and lon swapped) is outside BC.
    if not tiles and not off_globe:
        raise BuildError("no-features", "no feature has usable geometry")
    if not in_bc:
        raise BuildError("outside-bc", "the layer lies entirely outside BC")
    try:
        write_tiles(TILE_LAYER, tiles, work, name="tiles.pmtiles")
        write_fgb(query_rows, work)
    except RuntimeError as e:
        log.info("the import outputs were not written: %s", e)
        raise BuildError("cannot-build", "a map layer cannot be built from this file") from e
    bounds = [round(min(b[0] for b in boxes), 7), round(min(b[1] for b in boxes), 7),
              round(max(b[2] for b in boxes), 7), round(max(b[3] for b in boxes), 7)]
    return {"features": len(tiles), "dropped": dropped, "repaired": repaired}, bounds


def write_fgb(rows, work):
    src = work / "query.geojsonl"
    with src.open("w") as f:
        for row in rows:
            f.write(json.dumps(row, separators=(",", ":")) + "\n")
    run = subprocess.run(["ogr2ogr", "-if", "GeoJSONSeq", "-f", "FlatGeobuf", "-nln", TILE_LAYER,
                          "-nlt", "GEOMETRY", str(work / "features.fgb"), str(src)],
                         capture_output=True, text=True, check=False)
    if run.returncode != 0:
        raise RuntimeError(f"FlatGeobuf write failed: {run.stderr.strip()[-500:]}")


def build_import(store, import_id, source):
    """Returns the done message's outcome fields; uploads outputs only when the import is ready."""
    name, size = source
    ext = Path(name).suffix.lower()
    with tempfile.TemporaryDirectory(prefix="map-import-") as td:
        work = Path(td)
        try:
            if ext not in DRIVERS:
                raise BuildError("unsupported-type", f"{ext or 'no extension'} is not an accepted file type")
            if size > MAX_SOURCE_BYTES:
                raise BuildError("too-large", f"the file is over {MAX_SOURCE_BYTES} bytes")
            local = work / f"upload{ext}"
            store.download(name, local)
            path = unpack_shapefile(local, work) if ext == ".zip" else local
            counts, bounds = convert(path, DRIVERS[ext], work)
        except BuildError as e:
            log.warning("import %s failed: %s", import_id, e)
            return {"status": "failed", "reason": e.code, "message": e.message, "counts": None, "bounds": None}
        store.upload(f"{import_id}/tiles.pmtiles", work / "tiles.pmtiles")
        store.upload(f"{import_id}/features.fgb", work / "features.fgb")
    return {"status": "ready", "reason": None, "message": None, "counts": counts, "bounds": bounds}


def run_import_once(import_queue, poison, done_queue, store):
    """Take one message and settle it. Returns the outcome, "empty" when the queue had none."""
    msg = import_queue.receive_message(visibility_timeout=VISIBILITY_SECONDS)
    if msg is None:
        log.info("queue empty")
        return "empty"
    try:
        body = json.loads(msg.content)
        import_id, user_id = body["importId"], body["userId"]
    except (ValueError, KeyError, TypeError):
        import_id = user_id = None
    if not isinstance(import_id, str) or not IMPORT_ID.match(import_id) or not isinstance(user_id, str) \
            or not 0 < len(user_id) <= MAX_USER_ID or msg.dequeue_count >= POISON_AT:
        return to_poison(import_queue, poison, msg, f"after {msg.dequeue_count} dequeues")
    result_name = f"{import_id}/result.json"
    done = store.read(result_name)
    if done is None:
        sources = store.list(f"{import_id}/source/")
        if not sources:
            # The owner deleted the import after settle; writing outputs now would leave orphan blobs.
            import_queue.delete_message(msg)
            log.info("import %s has no source; dropped", import_id)
            return "gone"
        if len(sources) == 1:
            outcome = build_import(store, import_id, sources[0])
        else:
            outcome = {"status": "failed", "reason": "bad-source", "message": "more than one source file",
                       "counts": None, "bounds": None}
        done = json.dumps({"importId": import_id, "userId": user_id, **outcome}).encode()
        # Written after the outputs, so a repeat message re-sends this instead of rebuilding blobs in use.
        store.write(result_name, done)
    done_queue.send_message(done.decode())
    import_queue.delete_message(msg)
    status = json.loads(done)["status"]
    log.info("settled import %s: %s", import_id, status)
    return status
