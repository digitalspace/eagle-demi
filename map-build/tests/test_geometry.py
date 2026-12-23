import math
import random

import pytest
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


def islands(n, size=same, lon=-131, lat=51):
    """n squares on a grid, by default west of the circle; square i is size(i) degrees across."""
    return [square(lon + (i % 100) * 0.01, lat + (i // 100) * 0.01, size(i))["coordinates"]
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
    query, tolerance, dropped, _ = geometry.fit_query_geometry(full)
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
    query, tolerance, dropped, _ = geometry.fit_query_geometry(full)
    assert tolerance > 0
    assert (dropped, kept(query, 700, half_metre)) == (0, list(range(700)))


def test_holes_inside_the_tolerance_are_filled_smallest_first_only_as_many_as_needed_and_larger_holes_stay():
    # Simplifying keeps every hole, so 1,100 holes can never fit 4096 points that way.
    small = [c[0] for c in islands(1100, growing, lon=-126.5, lat=53.5)]
    large = [square(-124.0, 54.5, 0.1)["coordinates"][0], square(-124.5, 55.0, 0.1)["coordinates"][0]]
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": [circle(10_000)[0], *small, *large]})
    query, tolerance, dropped, filled = geometry.fit_query_geometry(full)
    open_holes = shapely.STRtree(shapely.polygons(query.interiors))
    open_small = sorted(set(open_holes.query(shapely.polygons(small), predicate="intersects")[0]))
    assert dropped == 0 and filled == 1100 - len(open_small) > 0
    assert growing(filled - 1) < tolerance / geometry.M_PER_DEG
    assert open_small == list(range(1100 - len(open_small), 1100))
    assert len(set(open_holes.query(shapely.polygons(large), predicate="intersects")[0])) == 2
    # One more hole back would not fit.
    assert shapely.get_num_coordinates(query) + 5 > 4096 >= shapely.get_num_coordinates(query)


def test_a_part_whose_box_is_over_the_tolerance_is_skipped_and_smaller_parts_after_it_still_go():
    # The sliver is first in area order, but its box is 55 km, far over the tolerance the islands need.
    sliver = [[-128.0, 50.0], [-127.5, 50.0], [-127.5, 50.000001], [-128.0, 50.000001], [-128.0, 50.0]]
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": [
        circle(10_000), [sliver], *islands(1100, growing)]})
    query, tolerance, dropped, _ = geometry.fit_query_geometry(full)
    assert shapely.Polygon(sliver).area < shapely.Polygon(islands(1, growing)[0][0]).area
    assert query.intersects(shapely.Polygon(sliver))
    assert dropped == 1100 - len(kept(query, 1100, growing)) > 0
    assert tolerance < 1_000


def test_removing_a_part_removes_its_holes_and_counts_their_points_once():
    # Each holed island is 10 points; its hole is filled first, so dropping the island frees only 5 more.
    holed = [[c[0], square(c[0][0][0] + 0.0004, c[0][0][1] + 0.0004, 0.0002)["coordinates"][0]]
             for c in islands(1100)]
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": [circle(10_000), *holed]})
    query, _, dropped, filled = geometry.fit_query_geometry(full)
    assert dropped > 0 and filled == 1100 - dropped
    assert shapely.get_num_coordinates(query) + 5 > 4096 >= shapely.get_num_coordinates(query)


def test_a_shape_that_cannot_fit_at_100_km_still_raises():
    degree_squares = [square(-180 + (i % 100) * 2, -60 + (i // 100) * 2, 1)["coordinates"] for i in range(1100)]
    full, _ = geometry.normalise({"type": "MultiPolygon", "coordinates": degree_squares})
    with pytest.raises(geometry.GeometryError):
        geometry.fit_query_geometry(full)


def test_no_edge_is_longer_than_ten_km_after_densifying():
    # About 300 km east to west at 49 N, the case where a geodesic edge bows furthest from the line.
    full, _ = geometry.normalise({"type": "Polygon", "coordinates": [
        [[-124.0, 49.0], [-119.9, 49.0], [-119.9, 49.5], [-124.0, 49.5], [-124.0, 49.0]]]})
    query, _ = geometry.query_geometry(full)
    ring = list(query.exterior.coords)
    longest = max(haversine_m(a, b) for a, b in zip(ring, ring[1:]))
    assert longest <= 10_000


def line(coords):
    full, _ = geometry.normalise({"type": "LineString", "coordinates": coords})
    return full, geometry.query_geometry(full)[0]


def drawn_once(query):
    return math.isclose(query.length, shapely.unary_union(query).length, rel_tol=1e-9)


def test_a_line_that_retraces_itself_keeps_its_coverage_as_one_line_with_no_edge_drawn_twice():
    full, query = line([[-123, 49], [-122.99, 49], [-123, 49], [-123, 49.01]])
    assert query.equals(full) and drawn_once(query)
    assert query.geom_type == "LineString"


def test_a_line_that_partly_runs_back_over_itself_keeps_its_coverage_with_no_edge_drawn_twice():
    full, query = line([[-123, 49], [-122.98, 49], [-122.99, 49], [-122.99, 49.01]])
    assert query.equals(full) and drawn_once(query)


def test_a_line_that_runs_back_on_a_diagonal_has_the_doubled_stretch_merged():
    # At 7 decimals the third point is on the first edge only up to rounding, so a plain union sees no overlap.
    full, query = line([[-122.993771, 49.0074179], [-122.9920481, 49.0094245], [-122.9933964, 49.0078541],
                        [-122.992601, 49.0092232]])
    back = shapely.LineString(list(full.coords)[1:3]).length
    assert math.isclose(query.length, full.length - back, abs_tol=1e-6)
    assert query.hausdorff_distance(full) <= geometry.DOUBLED_EDGE_SNAP_DEG


def test_a_line_that_runs_back_5_cm_beside_itself_is_kept_as_delivered():
    # The third point is 5e-7 degrees (about 5 cm) off the first edge: two passes, not one drawn twice.
    coords = [[-123.0, 49.0], [-122.99, 49.0], [-122.995, 49.0000005], [-122.995, 49.01]]
    _, query = line(coords)
    assert query.geom_type == "LineString" and [list(c) for c in query.coords] == coords


def test_a_long_line_that_gains_a_doubled_edge_when_simplified_has_it_merged():
    # At 4 m the head loses its third point and runs back over its first edge; the 2 m zigzag tail
    # puts the line over the cap until 4 m.
    head = [[-122.99993, 49.00006], [-122.99999, 49.0], [-122.99996, 49.00007], [-122.99994, 49.00005],
            [-123.0, 49.00006]]
    tail = [[-123.0 - 0.00005 * i, 49.00006 + 0.00002 * (i % 2)] for i in range(1, 4200)]
    full, _ = geometry.normalise({"type": "LineString", "coordinates": head + tail})
    query, tolerance = geometry.query_geometry(full)
    assert tolerance > 0 and drawn_once(query)
    assert shapely.get_num_coordinates(query) <= 4096


def test_a_line_that_only_crosses_itself_is_returned_unchanged():
    coords = [[-123, 49], [-122.99, 49.01], [-122.99, 49], [-123, 49.01]]
    _, query = line(coords)
    assert query.geom_type == "LineString" and [list(c) for c in query.coords] == coords


def test_a_thousand_random_lines_that_only_cross_themselves_are_returned_unchanged():
    rng, crossing, changed = random.Random(17), 0, 0
    while crossing < 1000:
        coords = [[-123 + rng.random() * 0.05, 49 + rng.random() * 0.05] for _ in range(8)]
        full, query = line(coords)
        if full.is_simple:
            continue
        crossing += 1
        changed += query.geom_type != "LineString" or [list(c) for c in query.coords] != coords
    assert changed == 0
