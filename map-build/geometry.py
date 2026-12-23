"""Geometry rules for map rows. Input is a GeoJSON geometry in EPSG:4326, [lon, lat]; output is shapely."""
import math

import numpy as np
import shapely
from shapely.errors import ShapelyError
from shapely.geometry import shape
from shapely.geometry.polygon import orient

MAX_POINTS = 4096
MAX_EDGE_M = 10_000
EARTH_RADIUS_M = 6_371_008.8
M_PER_DEG = EARTH_RADIUS_M * math.pi / 180
# A degree of longitude is never longer than a degree of latitude, so an edge of this many degrees
# is at most MAX_EDGE_M on the ground in any direction. The margin covers float rounding.
SEGMENT_DEG = (MAX_EDGE_M - 50) / M_PER_DEG
MAX_TOLERANCE_M = 100_000
# A line that runs back over itself misses its own edge by rounding, up to about 1.4e-7 degrees at the
# 7 decimals ogr2ogr writes, so a union sees no overlap. Snapping within this (about 2 cm) joins them.
DOUBLED_EDGE_SNAP_DEG = 2e-7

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


def _drop_small_pieces(geom, tolerance):
    """Removes parts and holes inside a tolerance-sized box, smallest first, until the shape fits
    MAX_POINTS. Returns (geometry, parts dropped, holes filled), or None when it still does not fit."""
    size = tolerance / M_PER_DEG
    parts = _parts_of(geom, POLYGONAL)
    points = [shapely.get_num_coordinates(p) for p in parts]
    pieces = [(p.area, i, None, p.exterior) for i, p in enumerate(parts)]
    pieces += [(shapely.Polygon(r).area, i, j, r)
               for i, p in enumerate(parts) for j, r in enumerate(p.interiors)]
    total, dropped, filled = sum(points), set(), set()
    for _, i, j, ring in sorted(pieces, key=lambda piece: piece[0]):
        if total <= MAX_POINTS:
            break
        x0, y0, x1, y1 = ring.bounds
        if i in dropped or max(x1 - x0, y1 - y0) >= size:
            continue
        if j is None:
            total -= points[i]
            dropped.add(i)
        else:
            n = len(ring.coords)
            total, points[i] = total - n, points[i] - n
            filled.add((i, j))
    if total > MAX_POINTS:
        return None
    kept = [shapely.Polygon(p.exterior, [r for j, r in enumerate(p.interiors) if (i, j) not in filled])
            for i, p in enumerate(parts) if i not in dropped]
    holes = sum(i not in dropped for i, _ in filled)
    return (kept[0] if len(kept) == 1 else shapely.MultiPolygon(kept)), len(dropped), holes


def _without_doubled_edges(line):
    """Cosmos marks a line that runs back over itself invalid, so its doubled edges are merged."""
    edges = shapely.linestrings(np.concatenate([np.stack([c[:-1], c[1:]], axis=1) for c in map(
        shapely.get_coordinates, _parts_of(line, LINEAR))]))
    edges = edges[shapely.length(edges) > 0]
    vertices = shapely.points(np.unique(shapely.get_coordinates(line), axis=0))
    # Snap leaves a line alone at a point that is already its vertex, so each edge is snapped on its own
    # to the vertices near it.
    e, v = shapely.STRtree(vertices).query(edges, predicate="dwithin", distance=DOUBLED_EDGE_SNAP_DEG)
    snapped = shapely.snap(edges, shapely.multipoints(vertices[v], indices=e), DOUBLED_EDGE_SNAP_DEG)
    union = shapely.unary_union(snapped)
    length = shapely.length(snapped).sum()
    # The margin covers float rounding at the nodes the union adds where a line only crosses itself.
    if length - union.length > 1e-9 * length:
        return shapely.line_merge(union)
    return line


def fit_query_geometry(full):
    """The Cosmos copy: at most MAX_POINTS points, no edge over MAX_EDGE_M (densified after simplifying).
    Returns (geometry, tolerance in metres, 0 when unsimplified, parts dropped, holes filled)."""
    family = _family(full.geom_type)
    if family not in (POLYGONAL, LINEAR):
        return full, 0, 0, 0
    if family is LINEAR:
        full = _without_doubled_edges(full)
    tolerance, drop_small = 0, False
    while True:
        geom = full if tolerance == 0 else _tidy(
            shapely.simplify(full, tolerance / M_PER_DEG, preserve_topology=True), family)
        geom = shapely.segmentize(geom, SEGMENT_DEG)
        if family is LINEAR:
            geom = _without_doubled_edges(geom)
        if shapely.get_num_coordinates(geom) <= MAX_POINTS:
            return geom, tolerance, 0, 0
        if drop_small and (fitted := _drop_small_pieces(geom, tolerance)):
            return fitted[0], tolerance, *fitted[1:]
        tolerance = 1 if tolerance == 0 else tolerance * 2
        if tolerance > MAX_TOLERANCE_M:
            # Simplifying never removes a part or a hole, so 1,000+ of them need a pass that drops them.
            if drop_small or family is not POLYGONAL:
                raise GeometryError(f"cannot fit {MAX_POINTS} points within {MAX_TOLERANCE_M} m")
            tolerance, drop_small = 1, True


def query_geometry(full):
    """fit_query_geometry without the dropped-part and filled-hole counts."""
    return fit_query_geometry(full)[:2]
