import math

import shapely
from conftest import square

import geometry


def haversine_m(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * geometry.EARTH_RADIUS_M * math.asin(math.sqrt(h))


def test_clockwise_input_comes_out_counter_clockwise():
    full, _ = geometry.normalise(square(-123.0, 49.0, clockwise=True))
    assert full.exterior.is_ccw


def test_bow_tie_is_repaired_and_flagged():
    bow_tie = {"type": "Polygon", "coordinates": [[[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]]}
    full, repaired = geometry.normalise(bow_tie)
    assert repaired is True
    assert full.is_valid and full.area > 0


def test_overlapping_parts_are_dissolved():
    parts = {"type": "MultiPolygon", "coordinates": [square(0, 0, 2)["coordinates"],
                                                     square(1, 1, 2)["coordinates"]]}
    full, _ = geometry.normalise(parts)
    assert full.geom_type == "Polygon"
    assert full.area == 7


def circle(points):
    ring = [[-125 + 2 * math.cos(t), 54 + 2 * math.sin(t)]
            for t in (2 * math.pi * i / points for i in range(points))]
    return [ring + [ring[0]]]


def same(_i):
    return 0.001


def growing(i):
    return 0.001 + i * 0.000001


def islands(n, size=same):
    """n squares on a grid west of the circle; square i is size(i) degrees across."""
    return [square(-131 + (i % 100) * 0.01, 51 + (i // 100) * 0.01, size(i))["coordinates"]
            for i in range(n)]


def kept(query, n, size=same):
    """Indexes of the islands the query geometry still touches."""
    return [i for i, coords in enumerate(islands(n, size)) if query.intersects(shapely.Polygon(coords[0]))]


def test_ten_thousand_points_fit_the_cap_and_report_tolerance():
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": circle(10_000)})
    query, tolerance = geometry.query_geometry(full)
    assert shapely.get_num_coordinates(query) <= 4096
    assert tolerance > 0


def test_many_islands_drop_smallest_first_and_only_as_many_as_needed():
    # Each part keeps at least 4 points when simplified, so 1,100 islands can never fit 4096 points.
    second = square(-128.0, 49.0, 0.5)["coordinates"]
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": [
        circle(10_000), second, *islands(1100, growing)]})
    query, tolerance, dropped = geometry.fit_query_geometry(full)
    left = kept(query, 1100, growing)
    # Only parts smaller than the tolerance go: simplifying further is preferred to dropping more.
    assert growing(dropped - 1) < tolerance / geometry.M_PER_DEG
    assert shapely.get_num_coordinates(query) <= 4096
    assert query.contains(shapely.Point(-125, 54)) and query.contains(shapely.Point(-127.75, 49.25))
    assert left == list(range(1100 - len(left), 1100))
    assert dropped == 1100 - len(left) > 0
    # One more island back would not fit.
    assert shapely.get_num_coordinates(query) + 5 > 4096


def half_metre(_i):
    return 0.000005


def test_islands_stay_when_simplifying_alone_fits():
    # At 1 m the shape is over the cap and the islands are droppable; 2 m fits with every island.
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": [
        circle(10_000), *islands(700, half_metre)]})
    query, tolerance, dropped = geometry.fit_query_geometry(full)
    assert tolerance > 0
    assert (dropped, kept(query, 700, half_metre)) == (0, list(range(700)))


def test_no_edge_is_longer_than_ten_km_after_densifying():
    # About 300 km east to west at 49 N, the case where a geodesic edge bows furthest from the line.
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": [
        [[-124.0, 49.0], [-119.9, 49.0], [-119.9, 49.5], [-124.0, 49.5], [-124.0, 49.0]]]})
    query, _ = geometry.query_geometry(full)
    ring = list(query.exterior.coords)
    longest = max(haversine_m(a, b) for a, b in zip(ring, ring[1:]))
    assert longest <= 10_000
