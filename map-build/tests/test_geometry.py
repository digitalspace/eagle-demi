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


def test_ten_thousand_points_fit_the_cap_and_report_tolerance():
    ring = [[-125 + 2 * math.cos(t), 54 + 2 * math.sin(t)]
            for t in (2 * math.pi * i / 10_000 for i in range(10_000))]
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": [ring + [ring[0]]]})
    query, tolerance = geometry.query_geometry(full)
    assert shapely.get_num_coordinates(query) <= 4096
    assert tolerance > 0


def test_area_of_many_islands_keeps_its_large_parts_within_the_cap():
    # Each part keeps at least 4 points when simplified, so 1,100 islands can never fit 4096 points.
    islands = [square(-130 + (i % 100) * 0.05, 52 + (i // 100) * 0.05, 0.001)["coordinates"]
               for i in range(1100)]
    mainland = square(-128.0, 49.0, 1.0)["coordinates"]
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": [mainland, *islands]})
    query, tolerance = geometry.query_geometry(full)
    assert shapely.get_num_coordinates(query) <= 4096
    assert tolerance > 0
    assert query.contains(shapely.Point(-127.5, 49.5))


def test_no_edge_is_longer_than_ten_km_after_densifying():
    # About 300 km east to west at 49 N, the case where a geodesic edge bows furthest from the line.
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": [
        [[-124.0, 49.0], [-119.9, 49.0], [-119.9, 49.5], [-124.0, 49.5], [-124.0, 49.0]]]})
    query, _ = geometry.query_geometry(full)
    ring = list(query.exterior.coords)
    longest = max(haversine_m(a, b) for a, b in zip(ring, ring[1:]))
    assert longest <= 10_000
