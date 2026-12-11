"""Geometry rules for map rows. Input and output are GeoJSON-shaped dicts in EPSG:4326, [lon, lat]."""
import math

import shapely
from shapely.errors import ShapelyError
from shapely.geometry import mapping, shape
from shapely.geometry.polygon import orient

MAX_POINTS = 4096
MAX_EDGE_M = 10_000
EARTH_RADIUS_M = 6_371_008.8
M_PER_DEG = EARTH_RADIUS_M * math.pi / 180
# A degree of longitude is never longer than a degree of latitude, so an edge of this many degrees
# is at most MAX_EDGE_M on the ground in any direction. The margin covers float rounding.
SEGMENT_DEG = (MAX_EDGE_M - 50) / M_PER_DEG
MAX_TOLERANCE_M = 100_000

POLYGONAL = ("Polygon", "MultiPolygon")
LINEAR = ("LineString", "MultiLineString")


class GeometryError(ValueError):
    """The feature has no usable geometry; the caller drops it and reports it."""


def _family(geom_type):
    if geom_type in POLYGONAL:
        return POLYGONAL
    if geom_type in LINEAR:
        return LINEAR
    return ("Point", "MultiPoint")


def _parts_of(geom, family):
    if geom.is_empty:
        return []
    if geom.geom_type in family:
        return list(getattr(geom, "geoms", [geom]))
    if hasattr(geom, "geoms"):
        return [p for g in geom.geoms for p in _parts_of(g, family)]
    return []


def _tidy(geom, family):
    """Valid, same family, overlapping polygon parts dissolved, exterior rings counter-clockwise."""
    if family is POLYGONAL:
        parts = [p for g in _parts_of(geom, family) for p in _parts_of(shapely.make_valid(g), family)]
        merged = shapely.unary_union(parts) if parts else shapely.Polygon()
        polys = [orient(p, 1.0) for p in _parts_of(merged, family)]
        out = polys[0] if len(polys) == 1 else shapely.MultiPolygon(polys)
    else:
        parts = _parts_of(shapely.make_valid(geom) if not geom.is_valid else geom, family)
        if family is LINEAR:
            out = parts[0] if len(parts) == 1 else shapely.MultiLineString(parts)
        else:
            out = parts[0] if len(parts) == 1 else shapely.MultiPoint(parts)
    if out.is_empty:
        raise GeometryError("geometry is empty after repair")
    return out


def normalise(geojson):
    """Repair one delivered geometry. Returns (full shapely geometry, repaired flag)."""
    if not geojson:
        raise GeometryError("feature has no geometry")
    try:
        geom = shape(geojson)
        return _tidy(geom, _family(geom.geom_type)), not geom.is_valid
    except (ValueError, ShapelyError) as e:
        raise GeometryError(str(e)) from e


def query_geometry(full):
    """The Cosmos copy: at most MAX_POINTS points, no edge over MAX_EDGE_M. Returns (geometry,
    tolerance in metres, 0 when unsimplified); densifying after simplifying keeps both limits."""
    family = _family(full.geom_type)
    if family not in (POLYGONAL, LINEAR):
        return full, 0
    tolerance = 0
    while True:
        geom = full if tolerance == 0 else _tidy(
            shapely.simplify(full, tolerance / M_PER_DEG, preserve_topology=True), family)
        geom = shapely.segmentize(geom, SEGMENT_DEG)
        if shapely.get_num_coordinates(geom) <= MAX_POINTS:
            return geom, tolerance
        tolerance = 1 if tolerance == 0 else tolerance * 2
        if tolerance > MAX_TOLERANCE_M:
            raise GeometryError(f"cannot fit {MAX_POINTS} points within {MAX_TOLERANCE_M} m")


def haversine_m(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(h))


def to_geojson(geom):
    return mapping(geom)
